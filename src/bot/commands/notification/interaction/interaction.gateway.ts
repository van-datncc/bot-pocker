import { Injectable } from '@nestjs/common';
import { MezonClientService } from 'src/mezon/services/mezon-client.service';
import { NoteService } from 'src/bot/commands/notification/notification.service';

@Injectable()
export class InteractionGateway {
  constructor(
    private readonly clientSvc: MezonClientService,
    private readonly noteService: NoteService,
  ) {
    const client = this.clientSvc.getClient();
    
    client.on?.('click', this.onComponentClick.bind(this));
  }

  private async onComponentClick(data: any) {
    const id = String(data?.button_id ?? '');
    const prefix = id.split('_')[0]?.trim().toLowerCase();

    if (prefix === 'note') {
      await this.noteService.handleSelectNote(data);
      return;
    }

  }
}
