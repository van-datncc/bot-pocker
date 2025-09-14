// src/bot/commands/notification/note-cron.service.ts
import { Injectable, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import * as cron from 'node-cron';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Note } from 'src/bot/models/note.entity';
import { EMarkdownType, MezonClient } from 'mezon-sdk';
import { MezonClientService } from 'src/mezon/services/mezon-client.service';

type Job = cron.ScheduledTask;

const TZ = 'Asia/Ho_Chi_Minh';

@Injectable()
export class NoteCronService implements OnModuleInit, OnModuleDestroy {
  private jobs = new Map<number, Job>();
  private client: MezonClient;

  constructor(
    @InjectRepository(Note) private readonly noteRepo: Repository<Note>,
    private readonly mezon: MezonClientService,
  ) {
    this.client = this.mezon.getClient();
  }

  async onModuleInit() {
    const notes = await this.noteRepo.find({ where: { is_active: true } });
    for (const n of notes) this.scheduleFromNote(n);
  }

  onModuleDestroy() {
    for (const j of this.jobs.values()) { j.stop(); j.destroy(); }
    this.jobs.clear();
  }

  scheduleFromNote(n: Note) {
    this.unschedule(n.id);

    if (n.repeat === 'once') {
      const dt = this.buildOneTimeDate(n);
      if (!dt || dt.getTime() <= Date.now()) return;
    }

    const expr = this.buildCronExpr(n);
    if (!expr || !cron.validate(expr)) return;

    const job = cron.schedule(expr, async () => {
      const latest = await this.noteRepo.findOne({ where: { id: n.id } });
      if (!latest || !latest.is_active) {
        this.unschedule(n.id);
        return;
      }

      if (latest.repeat === 'once') {
        const today = new Date().toISOString().slice(0, 10);
        if (today !== (latest.one_time_date ?? '')) return; // safety
      }

      await this.sendReminder(latest);

      const now = new Date();

      if (latest.repeat === 'once') {
        latest.is_active = false;
        latest.next_run_at = null;
        latest.last_run_at = now;
        await this.noteRepo.save(latest);
        this.unschedule(latest.id);
      } else {
        latest.last_run_at = now;
        latest.next_run_at = this.computeNextAfter(now, latest);
        await this.noteRepo.save(latest);
      }
    }, { timezone: TZ });

    this.jobs.set(n.id, job);
  }

  /** Public API: huỷ lịch (khi xoá/tắt note) */
  unschedule(id: number) {
    const j = this.jobs.get(id);
    if (j) { j.stop(); j.destroy(); this.jobs.delete(id); }
  }

  private pre(t: string) {
  return [{ type: EMarkdownType.PRE as const, s: 0, e: t.length }];
}
private renderTable(title: string, rows: Array<{ label: string; value: any }>): string {
  const norm = rows.map(r => ({
    label: String(r.label ?? ''),
    value: String(r.value ?? '').replace(/\s+/g, ' ').trim(),
  }));
  const w1 = Math.max('Field'.length, ...norm.map(r => r.label.length));
  const w2 = Math.max('Value'.length, ...norm.map(r => r.value.length));

  const body = norm.map(r => `${r.label.padEnd(w1)}: ${r.value.padEnd(w2)}`).join('\n');
  return `${title}\n${body}`;
}

  private async sendReminder(n: Note) {
  const ch = await this.client.channels.fetch(n.channel_id);
  const table = this.renderTable('⏰ NOTE NOTIFICATION', [
    { label: 'Content', value: n.description },
  ]);

  const payload = { t: table, mk: this.pre(table) };
  const send = (ch as any).send;
  if (typeof send === 'function') await send.call(ch, payload);
}

  private buildCronExpr(n: Note): string | null {
    const [hh, mm] = (n.time_hhmm ?? '09:00').split(':').map(Number);

    if (n.repeat === 'daily') {
      return `${mm} ${hh} * * *`;
    }

    if (n.repeat === 'weekly') {
      const dow = (n.day_of_week ?? 1); 
      return `${mm} ${hh} * * ${dow}`;
    }

    if (n.repeat === 'monthly') {
      const dom = (n.day_of_month ?? 1); 
      return `${mm} ${hh} ${dom} * *`;
    }

    if (n.repeat === 'once') {
      const dt = this.buildOneTimeDate(n);
      if (!dt) return null;
      const m = dt.getMinutes();
      const h = dt.getHours();
      const d = dt.getDate();
      const mo = dt.getMonth() + 1;
      return `${m} ${h} ${d} ${mo} *`;
    }

    return null;
  }

  private buildOneTimeDate(n: Note): Date | null {
    if (!n.one_time_date || !n.time_hhmm) return null;
    const [yy, mm, dd] = n.one_time_date.split('-').map(Number);
    const [h, m] = n.time_hhmm.split(':').map(Number);
    return new Date(yy, (mm - 1), dd, h, m, 0, 0);
  }

  private computeNextAfter(ref: Date, n: Note): Date | null {
    const [h, m] = n.time_hhmm.split(':').map(Number);
    const base = new Date(ref); base.setSeconds(0, 0);

    if (n.repeat === 'daily') {
      base.setHours(h, m, 0, 0);
      if (base <= ref) base.setDate(base.getDate() + 1);
      return base;
    }

    if (n.repeat === 'weekly') {
      const want = n.day_of_week ?? 1;
      base.setHours(h, m, 0, 0);
      const cur = ref.getDay();
      let diff = want - cur;
      if (diff < 0 || (diff === 0 && base <= ref)) diff += 7;
      base.setDate(ref.getDate() + diff);
      return base;
    }

    if (n.repeat === 'monthly') {
      const want = n.day_of_month ?? 1;
      const y = ref.getFullYear(), mo = ref.getMonth();
      const dim = new Date(y, mo + 1, 0).getDate();
      const day = Math.min(want, dim);
      const cand = new Date(y, mo, day, h, m, 0, 0);
      if (cand <= ref) {
        const y2 = mo === 11 ? y + 1 : y;
        const m2 = (mo + 1) % 12;
        const dim2 = new Date(y2, m2 + 1, 0).getDate();
        return new Date(y2, m2, Math.min(want, dim2), h, m, 0, 0);
      }
      return cand;
    }

    return null;
  }
}
