import { Injectable, Logger } from '@nestjs/common';
import { EMarkdownType, MezonClient } from 'mezon-sdk';
import { MezonClientService } from 'src/mezon/services/mezon-client.service';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Note } from 'src/bot/models/note.entity';
import { NoteCronService } from 'src/bot/commands/note-cron/note-cron.service';

import { EmbedProps, MEZON_EMBED_FOOTER } from 'src/bot/constants/configs';
import { getRandomColor } from 'src/bot/utils/helps';

type Repeat = 'once' | 'daily' | 'weekly' | 'monthly';

const REPEAT_VALUES = new Set<Repeat>(['once', 'daily', 'weekly', 'monthly']);
const TZ = 'Asia/Ho_Chi_Minh';

@Injectable()
export class NoteService {
  private readonly logger = new Logger(NoteService.name);
  private client: MezonClient;

  constructor(
    private readonly clientService: MezonClientService,
    @InjectRepository(Note) private readonly noteRepo: Repository<Note>,
    private readonly noteCron: NoteCronService,
  ) {
    this.client = this.clientService.getClient();
  }

  private pre(t: string) {
    return [{ type: EMarkdownType.PRE as const, s: 0, e: t.length }];
  }

  private parseExtra(raw: any): Record<string, any> {
    if (!raw) return {};
    if (typeof raw === 'string') {
      try { return JSON.parse(raw); } catch { return {}; }
    }
    if (typeof raw === 'object') return raw;
    return {};
  }

  private isLocalDateTime(s: string) {
    return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(s);
  }

  private autoName(desc: string) {
    const s = (desc ?? '').trim().replace(/\s+/g, ' ');
    const line = s.split('\n')[0] ?? s;
    const cut = line.slice(0, 80);
    return cut || 'Reminder';
  }

  private isHttpUrl(u: string) {
    try {
      const x = new URL(u);
      return x.protocol === 'http:' || x.protocol === 'https:';
    } catch { return false; }
  }
  private isProbableImageUrl(u: string) {
    try {
      const p = new URL(u).pathname.toLowerCase();
      return /\.(png|jpe?g|gif|webp|bmp|svg)$/.test(p);
    } catch { return false; }
  }

  private computeNextFromDT(now: Date, repeat: Repeat, dt: Date) {
    const H = dt.getHours();
    const M = dt.getMinutes();

    if (repeat === 'once') {
      return { next: dt, dateOnce: dt.toISOString().slice(0, 10) };
    }

    if (repeat === 'daily') {
      const cand = new Date(now);
      cand.setSeconds(0, 0);
      cand.setHours(H, M, 0, 0);
      if (cand <= now) cand.setDate(cand.getDate() + 1);
      return { next: cand };
    }

    if (repeat === 'weekly') {
      const wantDOW = dt.getDay();
      const cand = new Date(now);
      cand.setSeconds(0, 0);
      cand.setHours(H, M, 0, 0);
      const curr = now.getDay();
      let diff = wantDOW - curr;
      if (diff < 0 || (diff === 0 && cand <= now)) diff += 7;
      cand.setDate(cand.getDate() + diff);
      return { next: cand, dow: wantDOW };
    }

    const wantDOM = dt.getDate();
    const cand = new Date(now);
    cand.setSeconds(0, 0);
    cand.setHours(H, M, 0, 0);
    const y = now.getFullYear();
    const m = now.getMonth();
    const dim = new Date(y, m + 1, 0).getDate();
    cand.setDate(Math.min(wantDOM, dim));
    if (cand <= now) {
      const y2 = m === 11 ? y + 1 : y;
      const m2 = (m + 1) % 12;
      const dim2 = new Date(y2, m2 + 1, 0).getDate();
      cand.setFullYear(y2, m2, Math.min(wantDOM, dim2));
    }
    return { next: cand, dom: wantDOM };
  }

  async handleSelectNote(data: any) {
    try {
      const id = String(data?.button_id ?? '');
      const parts = id.split('_');
      if ((parts[0] ?? '').toLowerCase() !== 'note') return;

      const action = parts[1];
      const authId = parts[2];
      const originMsgId = parts[parts.length - 1];

      if (!data?.user_id || data.user_id !== authId) {
        this.logger.debug('Skip note click: user not authorized');
        return;
      }

      switch (action) {
        case 'CANCEL':
          await this.cancelCreate(data);
          return;
        case 'SUBMITCREATE':
          await this.submitCreate(data, originMsgId);
          return;
        default: {
          const ch = await this.client.channels.fetch(data.channel_id);
          const msg = await ch.messages.fetch(data.message_id);
          const t = `Unknown action: ${action}`;
          await msg.update({ t, mk: this.pre(t) });
          return;
        }
      }
    } catch (err) {
      this.logger.error('handleSelectNote error', err as any);
    }
  }

  private async cancelCreate(data: any) {
    const ch = await this.client.channels.fetch(data.channel_id);
    const msg = await ch.messages.fetch(data.message_id);
    const t = '❎ Đã hủy tạo reminder.';
    await msg.update({ t, mk: this.pre(t) });
  }

  private async submitCreate(data: any, originMsgId: string) {
    const ch = await this.client.channels.fetch(data.channel_id);
    const msg = await ch.messages.fetch(data.message_id);
    const extra = this.parseExtra(data.extra_data);

    const DESC_ID = `note-${originMsgId}-desc-ip`;
    const REPT_ID = `note-${originMsgId}-repeat-sel`;
    const IMG_ID  = `note-${originMsgId}-img-ip`;   // 👈 NEW (input ảnh)
    const DT_ID   = `note-${originMsgId}-dt-ip`;

    const description = String(extra[DESC_ID] ?? '').trim();
    const repeat = (typeof extra[REPT_ID] === 'string'
      ? extra[REPT_ID]
      : extra[REPT_ID]?.value) as Repeat | undefined;
    const dtStr = String(extra[DT_ID] ?? '').trim();

    const imageUrlRaw = String(extra[IMG_ID] ?? '').trim(); // 👈 NEW
    const imageUrl = imageUrlRaw || null;

    const errs: string[] = [];
    if (!description || description.length < 3) errs.push('- [Description] ≥ 3 ký tự.');
    if (!repeat || !REPEAT_VALUES.has(repeat)) errs.push('- [Repeat] không hợp lệ.');
    if (!this.isLocalDateTime(dtStr)) errs.push('- [Date time] phải dạng YYYY-MM-DDTHH:mm.');
    if (imageUrl && (!this.isHttpUrl(imageUrl) || !this.isProbableImageUrl(imageUrl))) {
      errs.push('- [Image URL] phải là http/https và trỏ tới file ảnh (.jpg/.png/.gif/.webp/...).');
    }

    if (errs.length) {
      const t = `[Reminder không hợp lệ]\n${errs.join('\n')}`;
      await msg.update({ t, mk: this.pre(t) });
      return;
    }

    const dt = new Date(dtStr);
    const now = new Date();

    const { next, dow, dom, dateOnce } = this.computeNextFromDT(now, repeat!, dt);
    if (next <= now) {
      const t = '⛔ Thời điểm nhắc phải ở tương lai.';
      await msg.update({ t, mk: this.pre(t) });
      return;
    }

    const HH = String(dt.getHours()).padStart(2, '0');
    const MM = String(dt.getMinutes()).padStart(2, '0');
    const time_hhmm = `${HH}:${MM}`;
    const autoName = this.autoName(description);

    const saved = await this.noteRepo.save({
      name: autoName,
      description,
      repeat: repeat!,
      time_hhmm,
      one_time_date: repeat === 'once' ? dateOnce! : null,
      day_of_week: repeat === 'weekly' ? (typeof dow === 'number' ? dow : dt.getDay()) : null,
      day_of_month: repeat === 'monthly' ? (typeof dom === 'number' ? dom : dt.getDate()) : null,
      channel_id: data.channel_id,
      user_id: data.user_id,
      next_run_at: next,
      is_active: true,

      image_url: imageUrl,
    } as any);

    this.noteCron.scheduleFromNote(saved);

    const embed: EmbedProps[] = [{
      color: getRandomColor(),
      title: '✅ Notification created',
      fields: [
        { name: 'Notification', value: String(repeat!) },
        { name: 'Notification Period', value: time_hhmm },
        { name: 'Next announcement', value: next.toLocaleString('vi-VN', { timeZone: TZ }) },
        { name: 'Content', value: description || '-' },
      ],
      ...(imageUrl ? { image: { url: imageUrl } } : {}),
      timestamp: new Date().toISOString(),
      footer: MEZON_EMBED_FOOTER,
    }];

    await msg.update({
      t: '',
      mk: [],
      embed,
      components: [],
    });
  }

  async deactivateNote(id: number) {
    await this.noteRepo.save({ id, is_active: false, next_run_at: null });
    this.noteCron.unschedule(id);
  }

  async reactivateNote(id: number) {
    const n = await this.noteRepo.findOne({ where: { id } });
    if (!n) return;
    n.is_active = true;
    if (!n.next_run_at) {
      const now = new Date();
      const [h, m] = (n.time_hhmm ?? '09:00').split(':').map(Number);
      let base = new Date(now);
      if (n.repeat === 'once' && n.one_time_date) {
        const [yy, mo, dd] = n.one_time_date.split('-').map(Number);
        base = new Date(yy, mo - 1, dd, h, m, 0, 0);
      } else {
        base.setHours(h, m, 0, 0);
      }
      const { next } = this.computeNextFromDT(now, n.repeat as Repeat, base);
      n.next_run_at = next;
    }
    const saved = await this.noteRepo.save(n);
    this.noteCron.scheduleFromNote(saved);
  }
}
