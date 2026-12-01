import { BadRequestException, Injectable, Logger, OnModuleInit, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Direction, MessageDirection, Prisma, Role } from '@prisma/client';
import * as fs from 'fs';
import { PrismaService } from '../../prisma/prisma.service';
import { ActivityService } from '../../activity/activity.service';
import { RealtimeGateway } from '../../realtime/realtime.gateway';
import { normalizePhone } from '../../common/phone';
import { findRepeatOfId } from '../../common/application-repeat';
import { callGemini, GeminiError, type GeminiTurn } from '../../ai/gemini';
import { callOpenAiChat, OpenAiError, transcribeOpenAi } from '../../ai/openai';
import { MetaChatsService } from '../meta/meta-chats.service';
import { MetaMediaService } from '../meta/meta.media';
import { instagramAccount, instagramAccounts, instagramConfig, REPLY_WINDOW_MS } from '../meta/meta.config';
import {
  AI_REPLY_SCHEMA,
  AI_REPLY_SCHEMA_OPENAI,
  buildSystemPrompt,
  DIRECTION_LABEL,
  DIRECTION_VALUES,
  NOTES_TEMPLATE,
  parseAiReply,
  type AiLead,
  type AiReply,
} from './chat-ai.prompt';

type CurrentUser = { id: string; role: Role; fullName?: string };

/** Настройки ИИ в IntegrationState под этим ключом. */
const SETTINGS_KEY = 'aiChat';

export interface AiChatSettings {
  enabled: boolean;
  notes: string;
  /**
   * 25.11.2026 — в каких аккаунтах Instagram ИИ отвечает (id). null — во всех
   * (так по умолчанию: памятка общая, решение владельца).
   */
  accounts: string[] | null;
  updatedAt: string | null;
  updatedByName: string | null;
}

/**
 * 26.11.2026 — ИИ в Instagram работает на OpenAI (решение владельца: «умная
 * модель, отвечает как человек, но не дорогая» → GPT mini). Gemini остаётся
 * только как запасной путь, если ключа OpenAI нет (OPENAI_API_KEY пустой).
 * Модели меняются переменными окружения без выката кода.
 */
type Provider = 'openai' | 'gemini';
/** Актуальная «мини» OpenAI на 26.11.2026: умная, при этом ~1 цент за ответ клиенту. */
const OPENAI_DEFAULT_MODEL = 'gpt-5.4-mini';
/** Запасная: основная недоступна ключу (404) или перегружена (5xx). Дешевле, тоже GPT-5. */
const OPENAI_FALLBACK_MODEL = 'gpt-5-mini';
const OPENAI_TRANSCRIBE_MODEL = 'gpt-4o-mini-transcribe';
/** Если модели расшифровки нет у ключа — старая проверенная. */
const OPENAI_TRANSCRIBE_FALLBACK = 'whisper-1';
const GEMINI_DEFAULT_MODEL = 'gemini-flash-latest';
const GEMINI_FALLBACK_MODEL = 'gemini-pro-latest';
const PROVIDER_LABEL: Record<Provider, string> = { openai: 'OpenAI', gemini: 'Gemini' };

/** Клиент часто пишет несколькими сообщениями подряд — ждём паузу, отвечаем на всё сразу. */
const DEBOUNCE_MS = Number(process.env.AI_CHAT_DEBOUNCE_MS) || 5000;
/** Отвечаем только на свежие сообщения: после включения ИИ или перезапуска он не разбирает старые хвосты. */
const FRESH_MS = 20 * 60_000;
/** «Опоздавшее» сообщение клиента: отправлено не раньше чем за минуту до нашего ответа, а записано после него. */
const LATE_MS = 60_000;
/** Сколько последних сообщений переписки видит модель. */
const HISTORY = 40;
/** Предохранитель от бесконечной переписки и расходов: столько ответов ИИ в чате за сутки. */
const MAX_AI_PER_DAY = 40;
/** Фото и голосовые — только из последних сообщений клиента, не больше стольких и такого размера. */
const MAX_MEDIA = 4;
const MAX_IMAGE_BYTES = 7 * 1024 * 1024;
/** Файл клиента ещё качается — ждём его до стольких раз по 4 секунды. */
const MEDIA_WAIT_TRIES = 6;
/** Каталог программ в промпте — кэш на 5 минут. */
const CATALOG_TTL_MS = 5 * 60_000;

const KIND_TEXT: Record<string, string> = {
  IMAGE: '[фото]',
  VIDEO: '[видео]',
  AUDIO: '[голосовое сообщение]',
  FILE: '[файл]',
  STICKER: '[стикер]',
  SHARE: '[публикация из Instagram]',
  REEL: '[reels из Instagram]',
  STORY: '[ответ на историю Instagram]',
  LOCATION: '[место на карте]',
  CONTACT: '[контакт]',
  UNSUPPORTED: '[сообщение, которое не видно]',
};

const IMAGE_MIME = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif']);

/**
 * 21.11.2026 — ИИ-помощник отвечает клиентам в Instagram Direct.
 *
 * Как работает:
 *  1. Новое сообщение клиента (MetaChatsService.onInbound) ставит чат в очередь
 *     с паузой 5 секунд — клиент часто пишет несколькими сообщениями подряд.
 *  2. Отвечает, только если: ИИ включён руководством, чат свободный (никто его
 *     не ведёт), в этом чате ИИ не выключали, последнее сообщение — клиента,
 *     оно свежее и окно 24 часа открыто.
 *  3. Пока модель думает, клиент видит «печатает…», сотрудники — «ИИ печатает…».
 *  4. Если за это время клиент дописал — ответ выбрасывается и готовится заново
 *     уже на всё; если чат взял менеджер — ответ не уходит.
 *  5. Из ответа модели: текст клиенту, данные клиента (имя, телефон, возраст,
 *     интерес, уровень) и признак «нужен менеджер». Есть имя и телефон, а
 *     карточки у чата нет — создаётся заявка (источник Instagram) и чат
 *     привязывается к ней; «нужен менеджер» — уведомление всем сотрудникам.
 *
 * Сервер один (Railway), поэтому очередь — в памяти процесса. Перезапуск при
 * выкате теряет только ожидающие 5 секунд; старые сообщения ИИ не разбирает.
 */
@Injectable()
export class ChatAiService implements OnModuleInit {
  private readonly logger = new Logger(ChatAiService.name);
  private readonly openaiKey: string | null;
  private readonly openaiModel: string;
  private readonly openaiFallback: string;
  private readonly transcribeModel: string;
  private readonly geminiKey: string | null;
  private readonly geminiModel: string;

  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private running = new Set<string>();
  private dirty = new Set<string>();
  private mediaWaits = new Map<string, number>();
  private catalogCache: { at: number; text: string; count: number } | null = null;

  constructor(
    config: ConfigService,
    private prisma: PrismaService,
    private meta: MetaChatsService,
    private media: MetaMediaService,
    private realtime: RealtimeGateway,
    private activity: ActivityService,
  ) {
    this.openaiKey = config.get<string>('OPENAI_API_KEY')?.trim() || null;
    this.openaiModel = config.get<string>('OPENAI_MODEL')?.trim() || OPENAI_DEFAULT_MODEL;
    this.openaiFallback = config.get<string>('OPENAI_FALLBACK_MODEL')?.trim() || OPENAI_FALLBACK_MODEL;
    this.transcribeModel = config.get<string>('OPENAI_TRANSCRIBE_MODEL')?.trim() || OPENAI_TRANSCRIBE_MODEL;
    this.geminiKey = config.get<string>('GEMINI_API_KEY') || config.get<string>('GOOGLE_API_KEY') || null;
    this.geminiModel = config.get<string>('AI_CHAT_MODEL') || GEMINI_DEFAULT_MODEL;
    const p = this.provider();
    this.logger.log(p ? `ИИ в Instagram: ${PROVIDER_LABEL[p]}, модель ${this.model}` : 'ИИ в Instagram: нет ключа (OPENAI_API_KEY) — отключён');
  }

  /** Кто отвечает клиентам: OpenAI, если задан его ключ; иначе Gemini (как было до 26.11.2026). */
  private provider(): Provider | null {
    if (this.openaiKey) return 'openai';
    if (this.geminiKey) return 'gemini';
    return null;
  }

  private get model(): string {
    return this.provider() === 'gemini' ? this.geminiModel : this.openaiModel;
  }

  onModuleInit() {
    this.meta.onInbound((id, channel) => {
      if (channel === 'INSTAGRAM') this.schedule(id);
    });
  }

  isAvailable() {
    return this.provider() !== null;
  }

  // =================================================================== настройки

  async settings(): Promise<AiChatSettings> {
    const row = await this.prisma.integrationState.findUnique({ where: { key: SETTINGS_KEY } });
    const v = (row?.value ?? {}) as Partial<AiChatSettings>;
    return {
      enabled: v.enabled === true,
      notes: typeof v.notes === 'string' ? v.notes : '',
      accounts: Array.isArray(v.accounts) ? v.accounts.filter((x): x is string => typeof x === 'string') : null,
      updatedAt: typeof v.updatedAt === 'string' ? v.updatedAt : null,
      updatedByName: typeof v.updatedByName === 'string' ? v.updatedByName : null,
    };
  }

  /** Для CRM: настройки + есть ли ключ, подключён ли Instagram, какая модель. */
  async publicSettings() {
    const s = await this.settings();
    return {
      ...s,
      available: this.isAvailable(),
      instagram: instagramConfig().enabled,
      model: this.model,
      template: NOTES_TEMPLATE,
      igAccounts: this.meta.instagramAccountsInfo(),
      provider: this.provider(),
    };
  }

  async saveSettings(dto: { enabled?: boolean; notes?: string; accounts?: string[] | null }, user: CurrentUser) {
    const cur = await this.settings();
    if (dto.enabled === true && !this.isAvailable()) {
      throw new BadRequestException('ИИ нельзя включить: на сервере не задан ключ OPENAI_API_KEY.');
    }
    // Галочки — только среди подключённых аккаунтов; отмечены все — значит «во всех» (null).
    let accounts = cur.accounts;
    if (dto.accounts !== undefined) {
      const known = instagramAccounts().map((a) => a.accountId);
      if (dto.accounts === null) accounts = null;
      else {
        const picked = [...new Set(dto.accounts)];
        const unknown = picked.filter((id) => !known.includes(id));
        if (unknown.length) throw new BadRequestException(`Аккаунт Instagram ${unknown.join(', ')} не подключён к CRM`);
        accounts = known.every((id) => picked.includes(id)) ? null : picked;
      }
    }
    const actor = await this.prisma.user.findUnique({ where: { id: user.id }, select: { fullName: true } });
    const next: AiChatSettings = {
      enabled: dto.enabled ?? cur.enabled,
      notes: dto.notes !== undefined ? dto.notes.slice(0, 30000) : cur.notes,
      accounts,
      updatedAt: new Date().toISOString(),
      updatedByName: actor?.fullName ?? null,
    };
    await this.prisma.integrationState.upsert({
      where: { key: SETTINGS_KEY },
      create: { key: SETTINGS_KEY, value: next as unknown as Prisma.InputJsonValue },
      update: { value: next as unknown as Prisma.InputJsonValue },
    });
    const changes: string[] = [];
    if (next.enabled !== cur.enabled) changes.push(next.enabled ? 'ИИ-помощник включён' : 'ИИ-помощник выключен');
    if (next.notes !== cur.notes) changes.push('изменена памятка для ИИ');
    if (JSON.stringify(next.accounts) !== JSON.stringify(cur.accounts)) {
      const names = this.meta.instagramAccountsInfo();
      const label = (id: string) => (names.find((a) => a.id === id)?.username ? `@${names.find((a) => a.id === id)!.username}` : id);
      changes.push(next.accounts === null ? 'ИИ отвечает во всех аккаунтах' : `ИИ отвечает в аккаунтах: ${next.accounts.map(label).join(', ') || 'ни в одном'}`);
    }
    if (changes.length) {
      this.activity
        .log({ actorId: user.id, actorRole: user.role, action: 'AI_CHAT_SETTINGS', details: `Instagram: ${changes.join(', ')}` })
        .catch(() => undefined);
    }
    this.realtime.emitAllStaff('ai-chat:settings', { enabled: next.enabled });
    return this.publicSettings();
  }

  // =================================================================== очередь

  /** Поставить чат в очередь на ответ (с паузой — вдруг клиент допишет). */
  schedule(conversationId: string, delay = DEBOUNCE_MS) {
    if (!this.isAvailable()) return;
    if (this.running.has(conversationId)) {
      // Модель уже думает над этим чатом — по окончании ответ проверит свежесть и перезапустится.
      this.dirty.add(conversationId);
      return;
    }
    const prev = this.timers.get(conversationId);
    if (prev) clearTimeout(prev);
    this.timers.set(
      conversationId,
      setTimeout(() => {
        this.timers.delete(conversationId);
        void this.run(conversationId);
      }, delay),
    );
  }

  private async run(conversationId: string) {
    if (this.running.has(conversationId)) {
      this.dirty.add(conversationId);
      return;
    }
    this.running.add(conversationId);
    try {
      await this.runOnce(conversationId);
    } catch (e) {
      this.logger.warn(`ИИ: чат ${conversationId}: ${(e as Error).message}`);
    } finally {
      this.running.delete(conversationId);
      if (this.dirty.delete(conversationId)) this.schedule(conversationId, 1500);
    }
  }

  private async runOnce(conversationId: string) {
    const settings = await this.settings();
    if (!settings.enabled || !instagramConfig().enabled) return;
    const conv = await this.prisma.conversation.findFirst({
      where: { id: conversationId, deletedAt: null },
      select: {
        id: true,
        channel: true,
        externalId: true,
        accountId: true,
        title: true,
        username: true,
        assignedToId: true,
        aiOff: true,
        aiHandoffAt: true,
        lastIncomingAt: true,
        applicationId: true,
        studentId: true,
        application: { select: { fullName: true, phone: true } },
        student: { select: { fullName: true } },
      },
    });
    if (!conv || conv.channel !== 'INSTAGRAM' || conv.assignedToId || conv.aiOff) return;
    // 25.11.2026 — аккаунт, в котором ИИ отвечать не должен (галочки в настройках).
    const accId = conv.accountId ?? instagramAccount(null)?.accountId ?? null;
    if (settings.accounts && (!accId || !settings.accounts.includes(accId))) return;
    if (!conv.lastIncomingAt || Date.now() - conv.lastIncomingAt.getTime() > REPLY_WINDOW_MS) return;

    const recent = await this.prisma.channelMessage.findMany({
      where: { conversationId, deletedAt: null },
      orderBy: { sentAt: 'desc' },
      take: HISTORY,
      include: { chatAttachments: { select: { kind: true, storedName: true, mimeType: true, size: true, downloadState: true, url: true } } },
    });
    // Неотвеченные сообщения клиента — после нашего последнего ответа. Плюс
    // «опоздавшие»: записаны в CRM уже после ответа, хотя отправлены чуть раньше
    // него (сообщения пачкой пишутся не по порядку: на первом создаётся чат и
    // грузится профиль). Их переносим в конец — модель ответит и на них.
    const byTime = [...recent].reverse();
    let lastOutIdx = -1;
    for (let i = byTime.length - 1; i >= 0; i--) {
      if (byTime[i].direction !== MessageDirection.INBOUND) {
        lastOutIdx = i;
        break;
      }
    }
    // Наш последний ответ — по времени записи в CRM: всё, что записано раньше, модель видела.
    let lastOut: (typeof byTime)[number] | null = null;
    for (const m of byTime) if (m.direction !== MessageDirection.INBOUND && (!lastOut || m.createdAt > lastOut.createdAt)) lastOut = m;
    const isLate = (m: (typeof byTime)[number]) =>
      m.direction === MessageDirection.INBOUND && !!lastOut && m.createdAt > lastOut.createdAt && lastOut.sentAt.getTime() - m.sentAt.getTime() < LATE_MS;
    const head = byTime.slice(0, lastOutIdx + 1);
    const before = head.filter((m) => !isLate(m));
    const unanswered = [...head.filter(isLate), ...byTime.slice(lastOutIdx + 1)];
    if (!unanswered.length) return; // уже ответили
    if (Date.now() - Math.max(...unanswered.map((m) => m.sentAt.getTime())) > FRESH_MS) return;

    const dayAgo = new Date(Date.now() - 86400_000);
    const aiToday = await this.prisma.channelMessage.count({ where: { conversationId, byAi: true, sentAt: { gte: dayAgo } } });
    if (aiToday >= MAX_AI_PER_DAY) {
      await this.handoff(conv, `ИИ ответил в этом чате уже ${aiToday} раз за сутки — дальше нужен менеджер.`);
      return;
    }

    const chrono = [...before, ...unanswered];
    const firstUnanswered = before.length;
    if (unanswered.some((m) => m.chatAttachments.some((a) => a.downloadState === 'PENDING'))) {
      const tries = (this.mediaWaits.get(conversationId) ?? 0) + 1;
      if (tries <= MEDIA_WAIT_TRIES) {
        this.mediaWaits.set(conversationId, tries);
        this.schedule(conversationId, 4000);
        return;
      }
    }
    this.mediaWaits.delete(conversationId);

    const turns = await this.buildTurns(chrono, firstUnanswered);
    this.meta.sendTyping(conv.id, conv.externalId, conv.accountId);
    this.meta.emitTyping(conv.id, true);
    let result: AiReply;
    try {
      result = await this.generate({
        notes: settings.notes,
        turns,
        client: { name: conv.title, username: conv.username },
        accountId: conv.accountId,
        existingCard: conv.application
          ? { fullName: conv.application.fullName, phone: conv.application.phone }
          : conv.student
            ? { fullName: conv.student.fullName, phone: null }
            : null,
      });
    } catch (e) {
      this.logger.warn(`ИИ не ответил в чате ${conversationId}: ${(e as Error).message}`);
      const p = this.provider();
      const why =
        e instanceof OpenAiError && e.code === 'insufficient_quota'
          ? 'на счёте OpenAI закончились деньги'
          : e instanceof OpenAiError && e.status === 401
            ? 'ключ OpenAI не подходит'
            : `сбой ${p ? PROVIDER_LABEL[p] : 'ИИ'}`;
      await this.handoff(conv, `ИИ не смог подготовить ответ (${why}) — ответьте клиенту сами.`);
      return;
    } finally {
      this.meta.emitTyping(conv.id, false);
    }

    // Пока модель думала, мир мог измениться.
    const fresh = await this.prisma.conversation.findFirst({ where: { id: conversationId, deletedAt: null }, select: { assignedToId: true, aiOff: true } });
    if (!fresh || fresh.assignedToId || fresh.aiOff) return;
    // Клиент написал, пока модель думала (в том числе «опоздавшее» сообщение со
    // временем раньше последнего) — этот ответ выбрасываем: по окончании run()
    // перезапустит, и ИИ ответит на всё сразу. Отметку ставит schedule() на
    // каждое новое сообщение клиента — сравнивать часы не нужно.
    if (this.dirty.has(conversationId)) return;
    const newest = await this.prisma.channelMessage.findFirst({
      where: { conversationId, deletedAt: null },
      orderBy: { sentAt: 'desc' },
      select: { id: true, direction: true },
    });
    if (newest && newest.id !== recent[0].id) {
      if (newest.direction === MessageDirection.INBOUND) this.dirty.add(conversationId);
      return;
    }
    if (!(await this.settings()).enabled) return;

    if (result.reply) await this.meta.sendAsAi(conversationId, result.reply);
    if (!conv.applicationId && !conv.studentId && result.lead) await this.maybeCreateApplication(conversationId, result.lead).catch((e) => this.logger.warn(`ИИ: заявка не создана: ${(e as Error).message}`));
    if (result.handoff) await this.handoff(conv, result.handoffReason || 'Клиенту нужен менеджер.');
    else if (!result.reply) this.meta.touch(conversationId);
  }

  /** Переписка → реплики модели. Фото и голосовые — только из неотвеченных сообщений клиента. */
  private async buildTurns(
    chrono: Array<
      Prisma.ChannelMessageGetPayload<{ include: { chatAttachments: { select: { kind: true; storedName: true; mimeType: true; size: true; downloadState: true; url: true } } } }>
    >,
    firstUnanswered: number,
  ): Promise<GeminiTurn[]> {
    const turns: GeminiTurn[] = [];
    let mediaLeft = MAX_MEDIA;
    for (let i = 0; i < chrono.length; i++) {
      const m = chrono[i];
      const role: GeminiTurn['role'] = m.direction === MessageDirection.INBOUND ? 'user' : 'model';
      const pieces: string[] = [];
      const media: NonNullable<GeminiTurn['media']> = [];
      if (m.deletedByContactAt) pieces.push('[клиент удалил это сообщение]');
      else {
        for (const a of m.chatAttachments) {
          let attached: { ok: boolean; note?: string } = { ok: false };
          if (role === 'user' && i >= firstUnanswered && mediaLeft > 0 && a.storedName && a.downloadState !== 'FAILED') {
            attached = await this.attachMedia(a, media);
            if (attached.ok) mediaLeft--;
          }
          const label = KIND_TEXT[a.kind] ?? '[вложение]';
          pieces.push(attached.note ?? (attached.ok ? label.replace(']', ' — приложено]') : label));
        }
        if (m.text) pieces.push(m.text);
      }
      const text = pieces.join('\n') || '[пустое сообщение]';
      const prev = turns[turns.length - 1];
      if (prev && prev.role === role) {
        prev.text = `${prev.text}\n${text}`;
        if (media.length) prev.media = [...(prev.media ?? []), ...media];
      } else {
        turns.push({ role, text, ...(media.length ? { media } : {}) });
      }
    }
    // Разговор для модели начинается с клиента.
    if (turns[0]?.role === 'model') turns.unshift({ role: 'user', text: '[начало переписки]' });
    return turns;
  }

  /**
   * Фото — картинкой в запрос. Голосовое: Gemini слушает звук сам, а текстовые
   * GPT аудио не принимают — для OpenAI голосовое сначала расшифровывается
   * (OPENAI_TRANSCRIBE_MODEL), и модель получает текст.
   */
  private async attachMedia(
    a: { kind: string; storedName: string | null; mimeType: string | null; size: number | null },
    out: NonNullable<GeminiTurn['media']>,
  ): Promise<{ ok: boolean; note?: string }> {
    if (!a.storedName) return { ok: false };
    try {
      if (a.kind === 'IMAGE' && IMAGE_MIME.has((a.mimeType ?? '').toLowerCase()) && (a.size ?? 0) <= MAX_IMAGE_BYTES) {
        const buf = await fs.promises.readFile(this.media.filePath(a.storedName));
        out.push({ mimeType: (a.mimeType ?? 'image/jpeg').toLowerCase(), data: buf.toString('base64') });
        return { ok: true };
      }
      if (a.kind === 'AUDIO') {
        const wav = await this.media.audioForAi(a.storedName);
        if (!wav) return { ok: false };
        if (this.provider() === 'openai') {
          const transcribe = (model: string) => transcribeOpenAi({ apiKey: this.openaiKey!, model, audio: wav, fileName: 'voice.wav', mime: 'audio/wav', timeoutSec: 45 });
          const text = await transcribe(this.transcribeModel).catch((e) => {
            if (e instanceof OpenAiError && (e.status === 404 || e.code === 'model_not_found') && this.transcribeModel !== OPENAI_TRANSCRIBE_FALLBACK) return transcribe(OPENAI_TRANSCRIBE_FALLBACK);
            throw e;
          });
          return { ok: true, note: text ? `[голосовое сообщение, расшифровка: «${text.slice(0, 3000)}»]` : '[голосовое сообщение — речь не разобрана]' };
        }
        out.push({ mimeType: 'audio/wav', data: wav.toString('base64') });
        return { ok: true };
      }
    } catch (e) {
      this.logger.warn(`ИИ: файл клиента не прочитан: ${(e as Error).message}`);
      if (a.kind === 'AUDIO') return { ok: false, note: '[голосовое сообщение — не удалось расшифровать]' };
    }
    return { ok: false };
  }

  // =================================================================== модель

  private async catalog(): Promise<{ text: string; count: number }> {
    if (this.catalogCache && Date.now() - this.catalogCache.at < CATALOG_TTL_MS) return this.catalogCache;
    const programs = await this.prisma.program.findMany({
      where: { deletedAt: null, published: true },
      orderBy: [{ direction: 'asc' }, { university: 'asc' }],
      select: { name: true, university: true, city: true, major: true, direction: true, cost: true, semesterCost: true, currency: true, duration: true, language: true, description: true },
      take: 300,
    });
    const money = (n: number, cur: string) => `${new Intl.NumberFormat('ru-RU').format(n)} ${cur === 'CNY' ? 'юаней' : cur}`;
    const lines = programs.map((p) => {
      const price = [p.cost != null ? `${money(p.cost, p.currency)} в год` : null, p.semesterCost != null ? `${money(p.semesterCost, p.currency)} за семестр` : null]
        .filter(Boolean)
        .join(', ');
      const desc = p.description ? p.description.replace(/\s+/g, ' ').trim() : '';
      return [
        `— ${p.name}: ${p.university}, город ${p.city}. Уровень: ${DIRECTION_LABEL[p.direction]}. Специальность: ${p.major}.`,
        price ? ` Стоимость: ${price}.` : '',
        p.duration ? ` Срок: ${p.duration}.` : '',
        p.language ? ` Язык обучения: ${p.language}.` : '',
        desc ? ` Описание: ${desc.length > 500 ? `${desc.slice(0, 500)}…` : desc}` : '',
      ].join('');
    });
    this.catalogCache = { at: Date.now(), text: lines.join('\n'), count: programs.length };
    return this.catalogCache;
  }

  private async generate(input: {
    notes: string;
    turns: GeminiTurn[];
    client: { name: string | null; username: string | null } | null;
    existingCard: { fullName: string; phone: string | null } | null;
    accountId?: string | null;
  }): Promise<AiReply> {
    const provider = this.provider();
    if (!provider) throw new ServiceUnavailableException('ИИ недоступен: на сервере не задан ключ OPENAI_API_KEY.');
    const cat = await this.catalog();
    const system = buildSystemPrompt({
      notes: input.notes,
      catalog: cat.text,
      catalogCount: cat.count,
      account: (() => {
        const id = instagramAccount(input.accountId)?.accountId;
        const name = this.meta.instagramAccountsInfo().find((a) => a.id === id)?.username;
        return name ? `@${name}` : null;
      })(),
      client: input.client,
      existingCard: input.existingCard,
      now: new Date(),
    });
    if (provider === 'openai') return this.generateOpenAi(system, input.turns);
    const call = (model: string) =>
      callGemini({
        model,
        apiKey: this.geminiKey!,
        system,
        turns: input.turns,
        maxOutputTokens: 4096,
        thinkingBudget: 1024,
        timeoutSec: 45,
        responseSchema: AI_REPLY_SCHEMA as unknown as Record<string, unknown>,
        temperature: 0.5,
      });
    let res;
    try {
      res = await call(this.model);
    } catch (e) {
      const status = (e as GeminiError).status;
      if (e instanceof GeminiError && (status === 429 || status === 503 || status === 500 || status === 404) && this.model !== GEMINI_FALLBACK_MODEL) {
        this.logger.warn(`ИИ: модель «${this.model}» не ответила (${status}), пробую «${GEMINI_FALLBACK_MODEL}»`);
        res = await call(GEMINI_FALLBACK_MODEL);
      } else throw e;
    }
    if (res.finishReason === 'SAFETY') {
      return { reply: '', handoff: true, handoffReason: 'ИИ не стал отвечать на это сообщение (правила безопасности Gemini) — ответьте сами.', lead: null };
    }
    const parsed = parseAiReply(res.text);
    if (!parsed) throw new Error(`ответ модели не разобран: ${res.text.slice(0, 200)}`);
    return parsed;
  }

  /**
   * OpenAI: основная модель, при недоступности (404 — нет у ключа, 429 —
   * лимит, 5xx — перегрузка) — запасная. Кончились деньги (insufficient_quota)
   * — запасная не поможет, сразу ошибка.
   */
  private async generateOpenAi(system: string, turns: GeminiTurn[]): Promise<AiReply> {
    const call = (model: string) =>
      callOpenAiChat({
        model,
        apiKey: this.openaiKey!,
        system,
        turns,
        schema: AI_REPLY_SCHEMA_OPENAI as unknown as Record<string, unknown>,
        maxOutputTokens: 4000,
        timeoutSec: 45,
        reasoningEffort: 'low',
      });
    let res;
    try {
      res = await call(this.openaiModel);
    } catch (e) {
      const err = e as OpenAiError;
      // 404 — модели нет у ключа; 429 — лимит запросов (у каждой модели свой); 5xx — сбой у OpenAI.
      const retryable = e instanceof OpenAiError && err.code !== 'insufficient_quota' && (err.status === 404 || err.status === 429 || err.status >= 500 || err.code === 'model_not_found');
      if (retryable && this.openaiFallback && this.openaiFallback !== this.openaiModel) {
        this.logger.warn(`ИИ: модель «${this.openaiModel}» не ответила (${err.status} ${err.code ?? ''}), пробую «${this.openaiFallback}»`);
        res = await call(this.openaiFallback);
      } else throw e;
    }
    if (res.refusal) {
      return { reply: '', handoff: true, handoffReason: 'ИИ не стал отвечать на это сообщение (правила OpenAI) — ответьте сами.', lead: null };
    }
    const parsed = parseAiReply(res.text);
    if (!parsed) throw new Error(`ответ модели не разобран (${res.finishReason}): ${res.text.slice(0, 200)}`);
    return parsed;
  }

  /**
   * «Проверить ИИ» в настройках: переписка, которую руководство набирает как
   * клиент, и памятка из поля (даже несохранённая). Ничего не уходит в
   * Instagram, ничего не пишется в базу.
   */
  async test(dto: { messages: Array<{ from: 'client' | 'ai'; text: string }>; notes?: string }) {
    const settings = await this.settings();
    const turns: GeminiTurn[] = [];
    for (const m of dto.messages.slice(-30)) {
      const role: GeminiTurn['role'] = m.from === 'client' ? 'user' : 'model';
      const text = (m.text ?? '').slice(0, 2000).trim();
      if (!text) continue;
      const prev = turns[turns.length - 1];
      if (prev && prev.role === role) prev.text += `\n${text}`;
      else turns.push({ role, text });
    }
    if (!turns.length || turns[turns.length - 1].role !== 'user') throw new BadRequestException('Последним должно быть сообщение клиента');
    if (turns[0].role === 'model') turns.unshift({ role: 'user', text: '[начало переписки]' });
    const started = Date.now();
    try {
      const r = await this.generate({ notes: dto.notes ?? settings.notes, turns, client: null, existingCard: null });
      return { ...r, ms: Date.now() - started, model: this.model };
    } catch (e) {
      if (e instanceof GeminiError) throw new ServiceUnavailableException(`Gemini не ответил: ${e.message}`);
      if (e instanceof OpenAiError) {
        throw new ServiceUnavailableException(
          e.code === 'insufficient_quota'
            ? 'OpenAI: на счёте закончились деньги — пополните баланс на platform.openai.com (Billing).'
            : e.status === 401
              ? 'OpenAI: ключ не подходит — проверьте OPENAI_API_KEY в Railway (ключ создаётся на platform.openai.com → API keys).'
              : `OpenAI не ответил: ${e.message}`,
        );
      }
      throw e;
    }
  }

  // =================================================================== последствия

  /**
   * Клиент дал номер, а карточки у чата нет — заявка из Instagram.
   * 26.11.2026 — достаточно номера: не назвался — имя из профиля Instagram
   * (решение владельца), в комментарии об этом пометка.
   */
  private async maybeCreateApplication(conversationId: string, lead: AiLead) {
    const saidName = (lead.fullName ?? '').replace(/\s+/g, ' ').trim();
    const phone = (lead.phone ?? '').trim();
    const phoneNormalized = normalizePhone(phone);
    if (!phoneNormalized || phoneNormalized.replace(/\D/g, '').length < 9) return;
    const known = DIRECTION_VALUES.includes(lead.direction as Direction);
    // Уровень обязателен в заявке. Не назвал — ставим бакалавриат и честно
    // пишем в комментарии, что его надо уточнить.
    const direction: Direction = known ? (lead.direction as Direction) : 'BACHELOR';
    const repeatOfId = await findRepeatOfId(this.prisma, phoneNormalized, null);
    const created = await this.prisma.$transaction(async (tx) => {
      const conv = await tx.conversation.findUnique({ where: { id: conversationId }, select: { applicationId: true, studentId: true, username: true, title: true, accountId: true } });
      if (!conv || conv.applicationId || conv.studentId) return null;
      // Имени в профиле нет — заголовок чата равен нику; тогда пишем «@ник», чтобы было понятно, что это ник.
      const title = (conv.title ?? '').trim();
      const profileName = title && title !== conv.username ? title : conv.username ? `@${conv.username}` : title;
      const fullName = saidName.length >= 2 ? saidName : profileName || 'Клиент из Instagram';
      const comment = [
        saidName.length >= 2 ? null : 'Клиент не назвался — имя взято из профиля Instagram.',
        lead.age ? `Возраст / класс: ${lead.age}` : null,
        lead.interest ? `Интересует: ${lead.interest}` : null,
        known ? null : 'Уровень ИИ не узнал — уточните (стоит «Бакалавриат» по умолчанию).',
        `Заявку создал ИИ-помощник по переписке в Instagram${conv.username ? ` (@${conv.username})` : ''}.`,
      ]
        .filter(Boolean)
        .join('\n');
      const app = await tx.application.create({
        data: {
          fullName: fullName.slice(0, 120),
          phone: phone.slice(0, 30),
          phoneNormalized,
          direction,
          comment,
          source: 'INSTAGRAM',
          sourceDetail: this.meta.sourceDetailFor(conv.username, conv.accountId),
          repeatOfId,
        },
        select: { id: true, fullName: true, phone: true },
      });
      await tx.conversation.update({ where: { id: conversationId }, data: { applicationId: app.id } });
      return { ...app, accountId: conv.accountId };
    });
    if (!created) return;
    this.logger.log(`ИИ создал заявку ${created.id} из чата ${conversationId}`);
    this.activity
      .log({
        actorId: null,
        actorName: 'ИИ-помощник',
        actorRole: 'AI',
        action: 'CONVERSATION_LINK',
        studentName: created.fullName,
        details: `ИИ создал заявку из чата Instagram: ${created.fullName}, ${created.phone} — ${DIRECTION_LABEL[direction]}`,
      })
      .catch(() => undefined);
    void this.meta.notifyAllStaff({
      type: 'APPLICATION_NEW',
      title: `Клиент оставил номер в ${this.meta.igLabel(created.accountId)} — новая заявка`,
      message: `${created.fullName}, ${created.phone} — ${DIRECTION_LABEL[direction]}. Свяжитесь с клиентом.`,
      payload: { applicationId: created.id, conversationId },
    });
    this.realtime.emitAllStaff('application:new', { id: created.id });
    this.meta.touch(conversationId);
  }

  /** ИИ просит менеджера: отметка в чате и уведомление всем (один раз, пока не снимут). */
  private async handoff(conv: { id: string; title: string | null; username: string | null; accountId?: string | null }, reason: string) {
    const res = await this.prisma.conversation.updateMany({
      where: { id: conv.id, aiHandoffAt: null },
      data: { aiHandoffAt: new Date(), aiHandoffReason: reason.slice(0, 300) },
    });
    if (res.count) {
      const who = conv.title ?? (conv.username ? `@${conv.username}` : 'Клиент');
      void this.meta.notifyAllStaff({ type: 'MESSAGE_INBOUND', title: `Клиенту в ${this.meta.igLabel(conv.accountId)} нужен менеджер`, message: `${who}: ${reason}`, payload: { conversationId: conv.id } });
    }
    this.meta.touch(conv.id);
  }
}
