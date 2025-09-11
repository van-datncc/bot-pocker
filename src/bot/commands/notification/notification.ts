import { ChannelMessage, EMessageComponentType, EButtonMessageStyle } from 'mezon-sdk';
import { Command } from 'src/bot/base/commandRegister.decorator';
import { CommandMessage } from 'src/bot/base/command.abstract';
import { MezonClientService } from 'src/mezon/services/mezon-client.service';
import { EmbedProps, MEZON_EMBED_FOOTER } from 'src/bot/constants/configs';
import { getRandomColor } from 'src/bot/utils/helps';

const NOTE_REPEAT = [
  { label: 'Chỉ 1 ngày', value: 'once' },
  { label: 'Hằng ngày',  value: 'daily' },
  { label: 'Hằng tuần',  value: 'weekly' },
  { label: 'Hằng tháng', value: 'monthly' },
] as const;

@Command('note')
export class NoteCommand extends CommandMessage {
  constructor(clientService: MezonClientService) { super(clientService); }

  async execute(_args: string[], message: ChannelMessage) {
    const ch = await this.getChannelMessage(message);
    const mid = message.message_id;

    const DESC_ID = `note-${mid}-desc-ip`;
    const REPT_ID = `note-${mid}-repeat-sel`;
    const IMG_ID  = `note-${mid}-img-ip`;      // 👈 NEW
    const DT_ID   = `note-${mid}-dt-ip`;       // datetime-local

    const embed: EmbedProps[] = [
      {
        color: getRandomColor(),
        title: 'Create reminder',
        fields: [
          { name: 'Description', value: '', inputs: {
            id: DESC_ID, type: EMessageComponentType.INPUT, component: {
              id: `${DESC_ID}-comp`, required: true, textarea: true, placeholder: 'Nội dung nhắc việc...'
            }}},
          { name: 'Repeat', value: '', inputs: {
            id: REPT_ID, type: EMessageComponentType.SELECT, component: {
              id: `${REPT_ID}-comp`, required: true, options: NOTE_REPEAT
            }}},

          { name: 'Image URL (optional)', value: '', inputs: {
            id: IMG_ID, type: EMessageComponentType.INPUT, component: {
              id: `${IMG_ID}-comp`,
              required: false,
              type: 'url',
              placeholder: 'https://example.com/photo.jpg'
            }}},

          { name: 'Date time', value: '', inputs: {
            id: DT_ID, type: EMessageComponentType.INPUT, component: {
              id: `${DT_ID}-comp`, required: true, type: 'datetime-local'
            }}},
        ],
        timestamp: new Date().toISOString(),
        footer: MEZON_EMBED_FOOTER,
      },
    ];

    const components = [
      { components: [
        { id: `note_CANCEL_${message.sender_id}_${message.clan_id}_${getRandomColor()}_${mid}`,
          type: EMessageComponentType.BUTTON, component: { label: 'Cancel', style: EButtonMessageStyle.SECONDARY }},
        { id: `note_SUBMITCREATE_${message.sender_id}_${message.clan_id}_${getRandomColor()}_${mid}`,
          type: EMessageComponentType.BUTTON, component: { label: 'Create', style: EButtonMessageStyle.SUCCESS }},
      ]},
    ];

    await ch?.reply({ embed, components });
  }
}
