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
            '❌ Lệnh không hợp lệ. Sử dụng: `!poker start [betAmount] [--with-dealer]`\n\n📖 **Hướng dẫn:**\n- `!poker start` - Tạo game giữa người chơi (mặc định)\n- `!poker start 2000` - Tạo game với mức cược 2000\n- `!poker start --with-dealer` - Tạo game có dealer\n- `!poker start 5000 --with-dealer` - Tạo game 5000 có dealer',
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
    const messageId = message.message_id!;

    let betAmount = 1000; // Default bet amount
    let argIndex = 0;
    let includeDealer = false; // Default no dealer

    // Check if first argument is a number (bet amount)
    if (args.length > 0 && !isNaN(parseInt(args[0]))) {
      betAmount = parseInt(args[0]);
      argIndex = 1; // Skip the bet amount when processing other args

      if (betAmount <= 0) {
        await this.sendMessage(message, '❌ Số tiền cược phải lớn hơn 0');
        return;
      }
    }

    // Check for dealer flags
    const remainingArgs = args.slice(argIndex);
    if (remainingArgs.includes('--with-dealer')) {
      includeDealer = true;
    } else if (remainingArgs.includes('--no-dealer')) {
      includeDealer = false;
    }

    const allPlayerIds = new Set([
      creatorId,
      ...mentions.map((m) => m.user_id),
    ]);

    // Only add dealer if explicitly requested
    if (includeDealer && allPlayerIds.size < 2) {
      allPlayerIds.add('DEALER');
    }

    // Check minimum players
    if (allPlayerIds.size < 2) {
      await this.sendMessage(
        message,
        '❌ Cần ít nhất 2 người chơi để bắt đầu game',
      );
      return;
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
        messageId,
        allPlayers,
        betAmount,
        includeDealer,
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
        const hasDealer = allPlayerIds.has('DEALER');
        const is1v1WithDealer = hasDealer && realPlayers.length === 1;

        let inviteMessage = '';

        if (is1v1WithDealer) {
          inviteMessage = `🎴 **Poker Invite (With Dealer)** 

${playerMentions} chơi 1v1 với Dealer!

📊 **Chi tiết:**
- 💰 Số tiền cược: ${betAmount}
- 🔄 Small Blind: 10, Big Blind: 20

⏰ **Game sẽ tự động bắt đầu sau 30 giây!**`;
        } else if (hasDealer) {
          inviteMessage = `🎴 **Poker Invite (With Dealer)** 

${playerMentions} được mời chơi Texas Hold'em với Dealer!

📊 **Chi tiết:**
- 👥 Người chơi: ${realPlayers.length}/10
- 💰 Số tiền cược: ${betAmount}
- 🔄 Small Blind: 10, Big Blind: 20

⏰ **Chọn trong 30 giây, game sẽ tự động bắt đầu!**`;
        } else {
          inviteMessage = `🎴 **Poker Invite** 

${playerMentions} được mời chơi Texas Hold'em giữa các người chơi!

📊 **Chi tiết:**
- 👥 Người chơi: ${realPlayers.length}/10
- 💰 Số tiền cược: ${betAmount}
- 🔄 Small Blind: 10, Big Blind: 20

⏰ **Chọn trong 30 giây, game sẽ tự động bắt đầu!**`;
        }

        const replyMessage = await messageChannel.reply({
          t: inviteMessage,
          components: components, // Hiển thị buttons cho tất cả trường hợp
        });

        // Lưu message ID để có thể update sau này
        if (replyMessage) {
          await this.pokerService.setInviteMessageId(
            inviteResult.gameId,
            replyMessage.message_id!,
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
