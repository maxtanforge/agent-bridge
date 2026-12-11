/** 飞书渠道：消息归一化、长连接事件、卡片回调、回复分片与 HTTP 请求取消。 */
import { AttachmentError, decodeAttachment } from './attachments.ts';
import * as lark from '@larksuiteoapi/node-sdk';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { DeliveryError, deliveryFailure, apiDeliveryFailure } from './delivery-error.ts';
import { z } from 'zod';
import type { Logger } from 'pino';
import type { Channel, Inbound, TaskReply, PromptAttachment } from './types.ts';
import { ActivityElementId, ContentElementId, FeishuReplies, richPost, streamCard } from './feishu-replies.ts';
import { errorExcerpt, errorFacts } from './diagnostics.ts';
import { feishuAppIdSchema } from './config.ts';

const eventSchema = z.object({
  sender: z.object({ sender_type: z.literal('user'), sender_id: z.object({ open_id: z.string().min(1) }) }),
  message: z.object({ message_id: z.string(), chat_id: z.string(), thread_id: z.string().optional(), parent_id: z.string().optional(),
    chat_type: z.enum(['p2p', 'group']), message_type: z.string(), content: z.string(),
    mentions: z.array(z.object({ key: z.string(), id: z.object({ open_id: z.string().optional() }) })).optional(),
  }),
});
/** 飞书回复消息类型：interactive 为卡片引用，post 为富文本。 */
const MsgType = { Card: 'interactive', Post: 'post' } as const;
/**
 * 将飞书消息事件归一化为 Inbound：非用户、无 @ 且无父消息的群聊事件返回 undefined。
 * 带父消息的未 @ 回复交给 Bridge 校验本人提问关联；超长/不支持的输入返回带 rejection 的消息，
 * 由 Bridge 回复提示而不执行。附件仅保留元数据，授权排队后再下载。
 */
export function normalizeInbound(raw: unknown, account: string, bot: string): Inbound | undefined {
  const parsed = eventSchema.safeParse(raw); if (!parsed.success) return;
  const { sender, message: m } = parsed.data;
  const mentions = (m.mentions ?? []).filter(x => x.id.open_id === bot);
  const unmentioned = m.chat_type === 'group' && !mentions.length;
  if (unmentioned && !m.parent_id) return;
  const base = { account, chat: m.chat_id, thread: m.thread_id ?? '', user: sender.sender_id.open_id, id: m.message_id, text: '',
    ...(m.parent_id ? { replyTo: m.parent_id } : {}), ...(m.chat_type === 'group' ? { group: true } : {}),
    ...(unmentioned ? { unmentioned: true } : {}) };
  if (m.message_type === 'image' || m.message_type === 'file') {
    try {
      if (m.content.length > 64000) throw new Error('metadata too large');
      const data = JSON.parse(m.content);
      const key = z.string().min(1).max(2048).parse(data[m.message_type === 'image' ? 'image_key' : 'file_key']);
      const name = m.message_type === 'file' ? z.string().max(1024).optional().parse(data.file_name) : undefined;
      return { ...base, text: m.message_type === 'image' ? '请分析这张图片。' : '请阅读这个文件。', attachment: { type: m.message_type, key, ...(name === undefined ? {} : { name }) } };
    } catch { return { ...base, rejection: '附件无效，请重新发送图片或文本文件。' }; }
  }
  if (m.message_type !== 'text') return { ...base, rejection: '暂不支持非文本消息，请发送文本指令。' };
  const tooLong = () => ({ ...base, rejection: '消息过长，请拆分为不超过 16000 字符的文本后重试。' });
  // 长度上限按移除 mention 之前的原始文本计算，避免移除后恰好达标。
  if (m.content.length > 64000) return tooLong();
  try {
    let text = z.object({ text: z.string() }).parse(JSON.parse(m.content)).text;
    if (text.length > 16000) return tooLong();
    for (const mention of mentions) text = text.replaceAll(mention.key, '');
    text = text.trim(); if (!text) return;
    return { ...base, text };
  } catch { return; }
}
export function normalizeMessage(raw: unknown, account: string, bot: string): Inbound | undefined {
  const message = normalizeInbound(raw, account, bot);
  return message?.rejection ? undefined : message;
}

export class Feishu implements Channel {
  client: lark.Client; ws: lark.WSClient; appId: string; bot: string; log: Logger;
  readonly http = lark.defaultHttpInstance.create({ timeout: 10000 });
  private readonly signals = new AsyncLocalStorage<AbortSignal | undefined>();
  private closed = true;
  private pendingStart?: { resolve(): void; reject(error: Error): void };
  private onFatal?: () => void;
  /** 断开计时的起点；undefined 表示连接就绪。 */
  private disconnectedSince?: number;
  private disconnectLimitMs = 600000;
  private watchdog?: ReturnType<typeof setInterval>;
  private readonly replies: FeishuReplies;
  constructor(appId: string, appSecret: string, bot: string, log: Logger) {
    this.appId = appId; this.bot = bot; this.log = log;
    this.http.interceptors.request.use(config => {
      const signal = this.signals.getStore();
      signal?.throwIfAborted();
      if (signal) config.signal = signal;
      return config;
    });
    this.http.interceptors.response.use(response => (response.config as unknown as Record<string, unknown>)['$return_headers'] ? { data: response.data, headers: response.headers } : response.data);
    // A custom logger prevents the SDK's `fatal || info` fallback from logging credentials.
    const silent = () => {};
    // The response interceptor preserves the SDK download wrapper when $return_headers is set.
    const httpInstance = this.http as unknown as NonNullable<ConstructorParameters<typeof lark.Client>[0]['httpInstance']>;
    const options = { appId, appSecret, httpInstance, loggerLevel: lark.LoggerLevel.fatal,
      logger: { error: silent, warn: silent, info: silent, debug: silent, trace: silent } };
    this.client = new lark.Client(options);
    this.replies = new FeishuReplies({
      create: async signal => {
        const response = await this.cardApi(signal, () => this.client.cardkit.v1.card.create({
          data: { type: 'card_json', data: streamCard() },
        }));
        if (!response.data?.card_id) throw new DeliveryError('missing_card_id', false);
        return response.data.card_id;
      },
      reply: async (message, card, uuid, signal) => {
        const messageId = await this.reply(message, MsgType.Card, JSON.stringify({ type: 'card', data: { card_id: card } }), uuid, signal);
        if (!messageId) throw new DeliveryError('missing_card_message_id', false);
        return messageId;
      },
      update: async (card, content, sequence, uuid, signal) => {
        await this.cardApi(signal, () => this.client.cardkit.v1.cardElement.content({
          path: { card_id: card, element_id: ContentElementId }, data: { content, sequence, uuid },
        }));
      },
      updateActivity: async (card, content, sequence, uuid, signal) => {
        await this.cardApi(signal, () => this.client.cardkit.v1.cardElement.patch({
          path: { card_id: card, element_id: ActivityElementId },
          data: { partial_element: JSON.stringify({ content }), sequence, uuid },
        }));
      },
      close: async (card, text, sequence, uuid, signal) => {
        await this.cardApi(signal, () => this.client.cardkit.v1.card.settings({ path: { card_id: card },
          data: { sequence, uuid, settings: JSON.stringify({ config: { streaming_mode: false,
            summary: { content: Array.from(text).slice(0, 100).join('') || '回复已结束' } } }) },
        }));
      },
      post: async (message, text, uuid, signal) => { await this.reply(message, MsgType.Post, richPost(text), uuid, signal); },
    }, (stage, error) => this.log.warn({ ...errorFacts(error), stage }, 'Feishu streaming degraded'));
    this.ws = new lark.WSClient({ ...options,
      onReady: () => {
        if (this.closed) return;
        this.disconnectedSince = undefined;
        this.pendingStart?.resolve(); this.pendingStart = undefined;
      },
      onError: error => this.connectionFailed(error),
      onReconnecting: () => {
        if (this.closed) return;
        this.disconnectedSince ??= Date.now();
        this.log.warn({ stage: 'feishu-reconnect' }, 'Feishu reconnecting');
      },
      onReconnected: () => {
        if (this.closed) return;
        const disconnectedMs = this.disconnectedSince === undefined ? undefined : Date.now() - this.disconnectedSince;
        this.disconnectedSince = undefined;
        this.log.info({ stage: 'feishu-reconnect', disconnectedMs }, 'Feishu reconnected');
      },
    });
  }
  private connectionFailed(error?: unknown) {
    if (this.closed) return;
    const pending = this.pendingStart; this.pendingStart = undefined;
    const fatal = this.onFatal;
    this.stop();
    // SDK errors may contain response bodies or credentials; the excerpt below is redacted and bounded.
    this.log.error({ ...errorFacts(error), errorMessage: errorExcerpt(error), stage: 'feishu-connection' }, 'Feishu connection failed');
    if (pending) pending.reject(new Error('Feishu connection failed'));
    else fatal?.();
  }
  /** 单条消息事件 → 归一化 → handle；失败只记日志（带错误 facts），不让长连接退出。 */
  private dispatchMessage(handle: (m: Inbound) => Promise<void>, data: unknown): Record<string, never> {
    const m = normalizeInbound(data, this.appId, this.bot);
    if (m) void handle(m).catch(error => this.log.error({ messageId: m.id, ...errorFacts(error), errorMessage: errorExcerpt(error), stage: 'message-handling' }, 'message handling failed'));
    return {};
  }
  async start(handle: (m: Inbound) => Promise<void>,
    options: { onFatal?: () => void; timeoutMs?: number; disconnectLimitMs?: number } = {}) {
    if (!this.closed) throw new Error('Feishu already started');
    if (!feishuAppIdSchema.safeParse(this.appId).success) throw new Error('Invalid Feishu app ID');
    const dispatcher = new lark.EventDispatcher({}).register({
      'im.message.receive_v1': data => this.dispatchMessage(handle, data),
    });
    this.closed = false; this.onFatal = options.onFatal;
    this.disconnectLimitMs = options.disconnectLimitMs ?? 600000;
    // 看门狗：SDK 长时间停留在重连中而没有 onError 时，主动退出交给部署环境重启。
    this.watchdog = setInterval(() => this.checkConnection(), 30000);
    this.watchdog.unref?.();
    const ready = new Promise<void>((resolve, reject) => { this.pendingStart = { resolve, reject }; });
    const deadline = setTimeout(() => this.connectionFailed(), options.timeoutMs ?? 30000);
    try {
      void this.ws.start({ eventDispatcher: dispatcher }).catch(() => this.connectionFailed());
      await ready;
    } finally { clearTimeout(deadline); }
  }
  /** 看门狗的判定；时间可注入以便测试。 */
  checkConnection(now = Date.now()) {
    if (this.closed || this.disconnectedSince === undefined) return;
    if (now - this.disconnectedSince < this.disconnectLimitMs) return;
    this.log.warn({ stage: 'feishu-watchdog' }, 'Feishu reconnecting exceeded the disconnect limit');
    const fatal = this.onFatal;
    this.stop();
    fatal?.();
  }
  stop() {
    this.closed = true; this.onFatal = undefined;
    if (this.watchdog) { clearInterval(this.watchdog); this.watchdog = undefined; }
    this.disconnectedSince = undefined;
    this.pendingStart?.reject(new Error('Feishu connection stopped')); this.pendingStart = undefined;
    this.ws.close({ force: true });
  }
  /** 发送回复消息；uuid 由内容派生，重试时平台幂等去重。话题内消息保持话题回复。 */
  private async reply(m: Inbound, type: string, content: string, uuid: string, signal?: AbortSignal) {
    try {
      signal?.throwIfAborted();
      const response = await this.signals.run(signal, () => this.client.im.message.reply({ path: { message_id: m.id },
        data: { msg_type: type, content, uuid, reply_in_thread: !!m.thread } }));
      signal?.throwIfAborted();
      if (response.code !== 0) throw apiDeliveryFailure(response.code);
      return response.data?.message_id;
    } catch (error) { throw deliveryFailure(error); }
  }
  async question(m: Inbound, text: string, questionId: string, signal?: AbortSignal) {
    const hint = m.group ? '群聊中请先 @机器人，再发送回答或 /answer 命令。\n\n' : '';
    let content = richPost(hint + text);
    if (Buffer.byteLength(content) > 28000) {
      await this.send(m, hint + text, signal);
      content = richPost(hint + '问题内容已分段发送，请回复本条消息回答；/questions 重新查看。');
    }
    return this.reply(m, MsgType.Post, content, questionId, signal);
  }
  private async cardApi<T extends { code?: number }>(signal: AbortSignal | undefined, operation: () => Promise<T>): Promise<T> {
    try {
      signal?.throwIfAborted();
      const response = await this.signals.run(signal, operation);
      signal?.throwIfAborted();
      if (response.code !== 0) throw apiDeliveryFailure(response.code);
      return response;
    } catch (error) { throw deliveryFailure(error); }
  }
  async prepare(m: Inbound, signal: AbortSignal): Promise<PromptAttachment[]> {
    if (!m.attachment) return [];
    try {
      signal.throwIfAborted();
      const resource = await this.signals.run(signal, () => this.client.im.messageResource.get({
        path: { message_id: m.id, file_key: m.attachment!.key }, params: { type: m.attachment!.type },
      }));
      return [await decodeAttachment(resource.getReadableStream(), m.attachment, signal)];
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof AttachmentError) throw error;
      throw new AttachmentError('附件下载失败，请确认机器人有读取消息资源的权限，并重新发送附件。');
    }
  }
  forgetTask(m: Inbound, id: string) { return this.replies.forget(m, id); }
  task(m: Inbound, reply: TaskReply, signal?: AbortSignal) { return this.replies.task(m, reply, signal); }
  async startTyping(m: Inbound, signal?: AbortSignal): Promise<string | undefined> {
    try {
      signal?.throwIfAborted();
      const response = await this.signals.run(signal, () => this.client.im.messageReaction.create({
        path: { message_id: m.id }, data: { reaction_type: { emoji_type: 'Typing' } },
      }));
      if (response.code !== 0) throw apiDeliveryFailure(response.code);
      const id = response.data?.reaction_id;
      if (signal?.aborted && id) await this.stopTyping(m, id, AbortSignal.timeout(3000));
      signal?.throwIfAborted();
      return id;
    } catch (error) { throw deliveryFailure(error); }
  }
  async stopTyping(m: Inbound, reaction: string, signal?: AbortSignal) {
    try {
      signal?.throwIfAborted();
      const response = await this.signals.run(signal, () => this.client.im.messageReaction.delete({
        path: { message_id: m.id, reaction_id: reaction },
      }));
      if (response.code !== 0) throw apiDeliveryFailure(response.code);
    } catch (error) { throw deliveryFailure(error); }
  }
  send(m: Inbound, text: string, signal?: AbortSignal) { return this.replies.send(m, text, signal); }
  /** 上传工作区文件并回传到原消息：扩展名决定图片或文件通道；uuid 由内容派生以支持幂等重试。 */
  async sendFile(m: Inbound, file: { name: string; data: Buffer }, signal?: AbortSignal) {
    try {
      signal?.throwIfAborted();
      const uuid = createHash('sha256').update(file.data).update(file.name).digest('hex').slice(0, 32);
      const image = /\.(png|jpe?g|gif|webp)$/i.test(file.name);
      if (image) {
        // SDK 的上传响应声明与运行时形状不一致，按运行时 { code, data } 处理。
        const response = await this.signals.run(signal, () => this.client.im.image.create({ data: { image_type: 'message', image: file.data } })) as { code?: number; data?: { image_key?: string } };
        if (response.code !== 0) throw apiDeliveryFailure(response.code);
        const key = response.data?.image_key;
        if (!key) throw new DeliveryError('missing_image_key', false);
        await this.reply(m, 'image', JSON.stringify({ image_key: key }), uuid, signal);
        return;
      }
      const fileType = file.name.toLowerCase().endsWith('.pdf') ? 'pdf' : 'stream';
      const response = await this.signals.run(signal, () => this.client.im.file.create({ data: { file_type: fileType, file_name: file.name, file: file.data } })) as { code?: number; data?: { file_key?: string } };
      if (response.code !== 0) throw apiDeliveryFailure(response.code);
      const key = response.data?.file_key;
      if (!key) throw new DeliveryError('missing_file_key', false);
      await this.reply(m, 'file', JSON.stringify({ file_key: key }), uuid, signal);
    } catch (error) { throw deliveryFailure(error); }
  }
}
