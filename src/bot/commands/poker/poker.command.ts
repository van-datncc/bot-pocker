import {
  ChannelMessage,
  EButtonMessageStyle,
  EMarkdownType,
  EMessageComponentType,
} from 'mezon-sdk';
import { CommandMessage } from '../../base/command.abstract';
import { Command } from '../../base/commandRegister.decorator';
import { PokerService } from './poker.service';
import { MezonClientService } from '../../../mezon/services/mezon-client.service';

@Command('poker')
export class PokerCommand extends CommandMessage {
  constructor(
    private pokerService: PokerService,
    clientService: MezonClientService,
  ) {
    super(clientService);
  }

  async execute(args: string[], message: ChannelMessage): Promise<void> {
    if (!args || args.length === 0) {
      await this.sendMessage(message, '❌ Sử dụng: `!poker <command> [args]`');
      return;
    }

    const command = args[0].toLowerCase();
    const commandArgs = args.slice(1);

    try {
      switch (command) {
        case 'start':
          await this.handleStart(commandArgs, message);
          break;
        default:
          await this.sendMessage(
            message,
            '❌ Lệnh không hợp lệ. Sử dụng: `!poker start|board|status|bet|raise|call|check|fold|allin|showdown|end`',
          );
      }
    } catch (error) {
      console.error('Poker command error:', error);
      await this.sendMessage(message, `❌ Lỗi: ${error.message}`);
    }
  }

  private async handleStart(
    args: string[],
    message: ChannelMessage,
  ): Promise<void> {
    const mentions = message.mentions || [];
    const creatorId = message.sender_id;
    const clanId = message.clan_id!;
    const channelId = message.channel_id!;

    // Parse bet amount from args - first argument should be the bet amount
    let betAmount = 1000; // Default bet amount
    let argIndex = 0;

    // Check if first argument is a number (bet amount)
    if (args.length > 0 && !isNaN(parseInt(args[0]))) {
      betAmount = parseInt(args[0]);
      argIndex = 1; // Skip the bet amount when processing other args

      if (betAmount <= 0) {
        await this.sendMessage(message, '❌ Số tiền cược phải lớn hơn 0');
        return;
      }
    }

    const allPlayerIds = new Set([
      creatorId,
      ...mentions.map((m) => m.user_id),
    ]);

    if (allPlayerIds.size < 2) {
      allPlayerIds.add('DEALER');
    }

    if (allPlayerIds.size > 10) {
      await this.sendMessage(message, '❌ Tối đa 10 người chơi');
      return;
    }

    // Check if all players have enough money
    const realPlayers = Array.from(allPlayerIds).filter(
      (id): id is string => id !== 'DEALER' && id !== undefined,
    );
    const insufficientFundsCheck = await this.pokerService.checkPlayersFunds(
      realPlayers,
      betAmount,
    );

    if (!insufficientFundsCheck.success) {
      await this.sendMessage(message, `❌ ${insufficientFundsCheck.message}`);
      return;
    }

    try {
      const allPlayers = Array.from(allPlayerIds).filter(
        (id) => id !== undefined,
      ) as string[];
      const inviteResult = await this.pokerService.createInvite(
        creatorId,
        clanId,
        channelId,
        allPlayers,
        betAmount,
      );

      if (!inviteResult.success) {
        await this.sendMessage(message, `❌ ${inviteResult.message}`);
        return;
      }

      // Tạo button components
      const components = [
        {
          components: [
            {
              id: `poker_join_${inviteResult.gameId}_${clanId}_${channelId}`,
              type: EMessageComponentType.BUTTON,
              component: {
                label: '🎯 Tham gia',
                style: EButtonMessageStyle.SUCCESS,
              },
            },
            {
              id: `poker_decline_${inviteResult.gameId}_${clanId}_${channelId}`,
              type: EMessageComponentType.BUTTON,
              component: {
                label: '❌ Từ chối',
                style: EButtonMessageStyle.DANGER,
              },
            },
          ],
        },
      ];

      // Gửi invite message
      const realPlayers = Array.from(allPlayerIds).filter(
        (id) => id !== 'DEALER',
      );
      const playerMentions = realPlayers.map((id) => `<@${id}>`).join(' ');

      const messageChannel = await this.getChannelMessage(message);
      if (messageChannel) {
        const is1v1 = realPlayers.length > 1;
        const inviteMessage = is1v1
          ? `🎴 **Poker Invite** 

${playerMentions} chơi 1v1 với Dealer!

📊 **Chi tiết:**

- 💰 Số tiền cược: ${betAmount}
- 🔄 Small Blind: 10, Big Blind: 20

⏰ **Game sẽ tự động bắt đầu sau 30 giây!**`
          : `🎴 **Poker Invite** 

${playerMentions} được mời chơi Texas Hold'em!

📊 **Chi tiết:**
- 👥 Người chơi: ${realPlayers.length}/10
- 💰 Số tiền cược: ${betAmount}
- 🔄 Small Blind: 10, Big Blind: 20

⏰ **Chọn trong 30 giây, game sẽ tự động bắt đầu!**`;

        const replyMessage = await messageChannel.reply({
          t: inviteMessage,
          components: components, // Hiển thị buttons cho tất cả trường hợp
        });

        // Lưu message ID để có thể update sau này
        if (replyMessage) {
          await this.pokerService.setInviteMessageId(
            inviteResult.gameId,
            replyMessage.toString(),
            clanId,
            channelId,
          );
        }
      }
    } catch (error) {
      await this.sendMessage(
        message,
        `❌ Không thể tạo invite: ${error.message}`,
      );
    }
  }

  private async sendMessage(
    message: ChannelMessage,
    content: string,
  ): Promise<void> {
    try {
      const messageChannel = await this.getChannelMessage(message);
      if (messageChannel) {
        await messageChannel.reply({
          t: content,
          mk: [{ type: EMarkdownType.PRE, s: 0, e: content.length }],
        });
      }
    } catch (error) {
      console.error('Error sending message:', error);
    }
  }
}
