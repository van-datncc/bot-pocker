import { Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, LessThanOrEqual } from 'typeorm';
import { Note } from '../../models/note.entity';
import { MezonClient } from 'mezon-sdk';
import { MezonClientService } from 'src/mezon/services/mezon-client.service';

import { EmbedProps, MEZON_EMBED_FOOTER } from 'src/bot/constants/configs';
import { getRandomColor } from 'src/bot/utils/helps';

@Injectable()
export class NoteScheduler {
  private readonly logger = new Logger(NoteScheduler.name);
  private client: MezonClient;

  constructor(
    @InjectRepository(Note) private readonly noteRepo: Repository<Note>,
    private readonly mezon: MezonClientService,
  ) {
    this.client = this.mezon.getClient();
  }

  @Interval(60_000)
  async tick() {
    const now = new Date();
    const due = await this.noteRepo.find({
      where: { is_active: true, next_run_at: LessThanOrEqual(now) },
      take: 50,
    });

    for (const n of due) {
      try {
        const ch = await this.client.channels.fetch(n.channel_id);

        const hasImage = !!(n as any).image_url && typeof (n as any).image_url === 'string';

        if (hasImage) {
          const embed: EmbedProps[] = [{
            color: getRandomColor(),
            title: n.name ?? 'Reminder',
            description: n.description ?? '',
            image: { url: (n as any).image_url },   // 👈 quan trọng
            timestamp: new Date().toISOString(),
            footer: MEZON_EMBED_FOOTER,
          }];

          if (typeof (ch as any).reply === 'function') {
            await (ch as any).reply({ embed });
          } else if (typeof (ch as any).send === 'function') {
            await (ch as any).send({ embed });
          } else if ((ch as any)?.messages?.create) {
            await (ch as any).messages.create({ embed });
          } else {
            await (ch as any).send?.({ t: `— ${n.description}\n(Ảnh: ${(n as any).image_url})` });
          }
        } else {
          await (ch as any).send?.({ t: `— ${n.description}` });
        }
        // =========================================

        let next: Date | null = null;
        if (n.repeat === 'once') {
          await this.noteRepo.save({ id: n.id, last_run_at: now, is_active: false, next_run_at: null });
          continue;
        }
        next = this.nextFrom(n, now);
        await this.noteRepo.save({ id: n.id, last_run_at: now, next_run_at: next });
      } catch (err) {
        this.logger.warn(`Send reminder failed for note ${n.id}: ${err instanceof Error ? err.message : String(err)}`);
        const next = new Date(Date.now() + 5 * 60_000);
        await this.noteRepo.save({ id: n.id, next_run_at: next });
      }
    }
  }

  private nextFrom(n: Note, ref: Date): Date {
    const [H, M] = (n.time_hhmm ?? '09:00').split(':').map(Number);
    const cand = new Date(ref);
    cand.setSeconds(0, 0);
    cand.setHours(H ?? 9, M ?? 0, 0, 0);

    if (n.repeat === 'daily') {
      if (cand <= ref) cand.setDate(cand.getDate() + 1);
      return cand;
    }

    if (n.repeat === 'weekly') {
      const target = typeof n.day_of_week === 'number' ? n.day_of_week : 1; // 0=CN..6=T7
      const curr = ref.getDay();
      let diff = target - curr;
      if (diff < 0 || (diff === 0 && cand <= ref)) diff += 7;
      cand.setDate(cand.getDate() + diff);
      return cand;
    }

    const dom = n.day_of_month ?? 1;
    const y = ref.getFullYear(), m = ref.getMonth();
    const dim = new Date(y, m + 1, 0).getDate();
    cand.setDate(Math.min(dom, dim));
    if (cand <= ref) {
      const y2 = m === 11 ? y + 1 : y;
      const m2 = (m + 1) % 12;
      const dim2 = new Date(y2, m2 + 1, 0).getDate();
      cand.setFullYear(y2, m2, Math.min(dom, dim2));
    }
    return cand;
  }
}
