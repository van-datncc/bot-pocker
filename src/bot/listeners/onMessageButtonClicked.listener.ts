import { OnEvent } from '@nestjs/event-emitter';
import { Events } from 'mezon-sdk';
import { Injectable } from '@nestjs/common';
import { RoleService } from '../commands/selfAssignableRoles/role.service';
import { DauGiaService } from '../commands/auction/auction.service';
import { DauGiaStartService } from '../commands/auction/auctionStart.service';
import { MylistService } from '../commands/mylist/mylist.service';
import { PokerService } from '../commands/poker/poker.service';

@Injectable()
export class ListenerMessageButtonClicked {
  constructor(
    private roleService: RoleService,
    private dauGiaService: DauGiaService,
    private dauGiaStartService: DauGiaStartService,
    private mylistService: MylistService,
    private pokerService: PokerService,
  ) {}

  @OnEvent(Events.MessageButtonClicked)
  async hanndleButtonForm(data) {
    try {
      console.log('🔘 Button clicked:', {
        buttonId: data.button_id,
        userId: data.user_id,
        channelId: data.channel_id,
        clanId: data.clan_id,
        messageId: data.message_id,
      });

      const args = data.button_id.split('_');
      const buttonConfirmType = args[0];

      console.log(
        '🔍 Button type detected:',
        buttonConfirmType,
        'from args:',
        args,
      );

      switch (buttonConfirmType) {
        case 'role':
          this.handleSelectRole(data);
          break;
        case 'daugia':
          this.handleDaugia(data);
          break;
        case 'joinauction':
          this.handleJoinAuction(data);
          break;
        case 'userjoinauction':
          this.handleUserJoinAuction(data);
          break;
        case 'updatedaugia':
          this.handleUpdateDaugia(data);
          break;
        case 'poker':
          this.handlePoker(data);
          break;
        default:
          console.log('❓ Unknown button type:', buttonConfirmType);
          break;
      }
    } catch (error) {
      console.log('❌ hanndleButtonForm ERROR', error);
    }
  }

  async handleSelectRole(data) {
    try {
      await this.roleService.handleSelectRole(data);
    } catch (error) {
      console.log('ERORR handleSelectPoll', error);
    }
  }

  async handleDaugia(data) {
    try {
      await this.dauGiaService.handleSelectDauGia(data);
    } catch (error) {
      console.log('ERORR handleSelectPoll', error);
    }
  }
  async handleJoinAuction(data) {
    try {
      await this.dauGiaStartService.handleJoinAuction(data);
    } catch (error) {
      console.log('ERORR handleSelectPoll', error);
    }
  }

  async handleUserJoinAuction(data) {
    try {
      await this.dauGiaStartService.handleUserJoinAuction(data);
    } catch (error) {
      console.log('ERORR handleSelectPoll', error);
    }
  }

  async handleUpdateDaugia(data) {
    try {
      await this.mylistService.handleUpdateDaugia(data);
    } catch (error) {
      console.log('ERORR handleSelectPoll', error);
    }
  }

  async handlePoker(data) {
    try {
      const args = data.button_id.split('_');
      const action = args[1];

      console.log('🎰 Poker button clicked:', {
        userId: data.user_id,
        buttonId: data.button_id,
        action: action,
        channelId: data.channel_id,
        messageId: data.message_id,
      });

      switch (action) {
        case 'join':
          await this.handlePokerJoin(data);
          break;
        case 'decline':
          await this.handlePokerDecline(data);
          break;
        case 'call':
          await this.handlePokerCall(data);
          break;
        case 'raise':
          await this.handlePokerRaise(data);
          break;
        case 'check':
          await this.handlePokerCheck(data);
          break;
        case 'allin':
          await this.handlePokerAllIn(data);
          break;
        case 'fold':
          await this.handlePokerFold(data);
          break;
        case 'start':
          await this.handlePokerStart(data);
          break;
        default:
          console.log('❓ Unknown poker action:', action);
          break;
      }
    } catch (error) {
      console.log('❌ ERROR handlePoker', error);
    }
  }

  // Xử lý button tham gia poker
  async handlePokerJoin(data) {
    try {
      // Trích xuất gameId từ message hoặc button_id
      const gameId = this.extractGameIdFromData(data);
      if (!gameId) {
        console.log('❌ Không tìm thấy gameId trong button data');
        return;
      }

      const result = await this.pokerService.handleButtonClick(
        data.user_id,
        'poker_join',
        gameId,
        data.channel_id,
        data.message_id,
      );

      console.log('🎯 Poker join result:', result);

      if (result.success) {
        // Thông báo thành công
        await this.sendSuccessResponse(data, result.message);

        if (result.gameStarted) {
          // Game đã bắt đầu, gửi thông báo đặc biệt
          await this.notifyGameStarted(data, gameId);
        } else if (result.shouldUpdate) {
          // Cập nhật message với trạng thái mới
          await this.updateInviteMessage(data, gameId);
        }
      } else {
        // Thông báo lỗi
        await this.sendErrorResponse(data, result.message);
      }
    } catch (error) {
      console.log('❌ ERROR handlePokerJoin:', error);
      await this.sendErrorResponse(data, 'Có lỗi xảy ra khi tham gia game!');
    }
  }

  // Xử lý button từ chối poker
  async handlePokerDecline(data) {
    try {
      const gameId = this.extractGameIdFromData(data);
      if (!gameId) {
        console.log('❌ Không tìm thấy gameId trong button data');
        return;
      }

      const result = await this.pokerService.handleButtonClick(
        data.user_id,
        'poker_decline',
        gameId,
        data.channel_id,
        data.message_id,
      );

      console.log('🎯 Poker decline result:', result);

      if (result.success) {
        await this.sendSuccessResponse(data, result.message);

        if (result.shouldUpdate) {
          await this.updateInviteMessage(data, gameId);
        }
      } else {
        await this.sendErrorResponse(data, result.message);
      }
    } catch (error) {
      console.log('❌ ERROR handlePokerDecline:', error);
      await this.sendErrorResponse(data, 'Có lỗi xảy ra khi từ chối game!');
    }
  }

  // Xử lý button start poker (nếu cần)
  async handlePokerStart(data) {
    try {
      // Logic cho button start nếu cần
      console.log('🚀 Poker start button clicked');
    } catch (error) {
      console.log('❌ ERROR handlePokerStart:', error);
    }
  }

  // Button: Call
  async handlePokerCall(data) {
    try {
      // Extract clanId và channelId từ button_id nếu data.clan_id undefined
      let clanId = data.clan_id;
      let channelId = data.channel_id;

      if (!clanId || !channelId) {
        const parts = data.button_id.split('_');
        // Format: poker_call_${gameId}_${clanId}_${channelId}
        if (parts.length >= 5) {
          clanId = parts[parts.length - 2];
          channelId = parts[parts.length - 1];
        }
      }

      const userId = data.user_id;

      console.log('🎰 Poker Call button clicked:', {
        userId: userId,
        buttonId: data.button_id,
        clanId: clanId,
        channelId: channelId,
        extractedFromButton: !data.clan_id,
      });

      if (!clanId || !channelId) {
        console.log('❌ Missing clanId or channelId for call button');
        return;
      }

      const result = await this.pokerService.makeCall(
        clanId,
        channelId,
        userId,
      );

      if (result.success) {
        console.log('✅ Poker Call success:', result.message);
      } else {
        console.log('❌ Poker Call failed:', result.message);
      }
    } catch (error) {
      console.log('❌ ERROR handlePokerCall:', error);
    }
  }

  // Button: Check
  async handlePokerCheck(data) {
    try {
      // Extract clanId và channelId từ button_id nếu data.clan_id undefined
      let clanId = data.clan_id;
      let channelId = data.channel_id;

      if (!clanId || !channelId) {
        const parts = data.button_id.split('_');
        // Format: poker_check_${gameId}_${clanId}_${channelId}
        if (parts.length >= 5) {
          clanId = parts[parts.length - 2];
          channelId = parts[parts.length - 1];
        }
      }

      const userId = data.user_id;

      console.log('🎰 Poker Check button clicked:', {
        userId: userId,
        buttonId: data.button_id,
        clanId: clanId,
        channelId: channelId,
        extractedFromButton: !data.clan_id,
      });

      if (!clanId || !channelId) {
        console.log('❌ Missing clanId or channelId for check button');
        return;
      }

      const result = await this.pokerService.makeCheck(
        clanId,
        channelId,
        userId,
      );

      if (result.success) {
        console.log('✅ Poker Check success:', result.message);
      } else {
        console.log('❌ Poker Check failed:', result.message);
      }
    } catch (error) {
      console.log('❌ ERROR handlePokerCheck:', error);
    }
  }

  // Button: Raise
  async handlePokerRaise(data) {
    try {
      // Extract clanId và channelId từ button_id nếu data.clan_id undefined
      let clanId = data.clan_id;
      let channelId = data.channel_id;

      if (!clanId || !channelId) {
        const parts = data.button_id.split('_');
        // Format: poker_raise_${gameId}_${clanId}_${channelId}
        if (parts.length >= 5) {
          clanId = parts[parts.length - 2];
          channelId = parts[parts.length - 1];
        }
      }

      const userId = data.user_id;

      console.log('🎰 Poker Raise button clicked:', {
        userId: userId,
        buttonId: data.button_id,
        clanId: clanId,
        channelId: channelId,
        extractedFromButton: !data.clan_id,
      });

      if (!clanId || !channelId) {
        console.log('❌ Missing clanId or channelId for raise button');
        return;
      }

      const result = await this.pokerService.makeRaiseByBetAmount(
        clanId,
        channelId,
        userId,
      );

      if (result.success) {
        console.log('✅ Poker Raise success:', result.message);
      } else {
        console.log('❌ Poker Raise failed:', result.message);
      }
    } catch (error) {
      console.log('❌ ERROR handlePokerRaise:', error);
    }
  }

  // Button: All-in
  async handlePokerAllIn(data) {
    try {
      // Extract clanId và channelId từ button_id nếu data.clan_id undefined
      let clanId = data.clan_id;
      let channelId = data.channel_id;

      if (!clanId || !channelId) {
        const parts = data.button_id.split('_');
        // Format: poker_allin_${gameId}_${clanId}_${channelId}
        if (parts.length >= 5) {
          clanId = parts[parts.length - 2];
          channelId = parts[parts.length - 1];
        }
      }

      const userId = data.user_id;

      console.log('🎰 Poker All-in button clicked:', {
        userId: userId,
        buttonId: data.button_id,
        clanId: clanId,
        channelId: channelId,
        extractedFromButton: !data.clan_id,
      });

      if (!clanId || !channelId) {
        console.log('❌ Missing clanId or channelId for all-in button');
        return;
      }

      const result = await this.pokerService.makeAllIn(
        clanId,
        channelId,
        userId,
      );

      if (result.success) {
        console.log('✅ Poker All-in success:', result.message);
      } else {
        console.log('❌ Poker All-in failed:', result.message);
      }
    } catch (error) {
      console.log('❌ ERROR handlePokerAllIn:', error);
    }
  }

  // Button: Fold
  async handlePokerFold(data) {
    try {
      // Extract clanId và channelId từ button_id nếu data.clan_id undefined
      let clanId = data.clan_id;
      let channelId = data.channel_id;

      if (!clanId || !channelId) {
        const parts = data.button_id.split('_');
        // Format: poker_fold_${gameId}_${clanId}_${channelId}
        if (parts.length >= 5) {
          clanId = parts[parts.length - 2];
          channelId = parts[parts.length - 1];
        }
      }

      const userId = data.user_id;

      console.log('🎰 Poker Fold button clicked:', {
        userId: userId,
        buttonId: data.button_id,
        clanId: clanId,
        channelId: channelId,
        extractedFromButton: !data.clan_id,
      });

      if (!clanId || !channelId) {
        console.log('❌ Missing clanId or channelId for fold button');
        return;
      }

      const result = await this.pokerService.makeFold(
        clanId,
        channelId,
        userId,
      );

      if (result.success) {
        console.log('✅ Poker Fold success:', result.message);
      } else {
        console.log('❌ Poker Fold failed:', result.message);
      }
    } catch (error) {
      console.log('❌ ERROR handlePokerFold:', error);
    }
  }

  // Trích xuất gameId từ data
  private extractGameIdFromData(data): string | null {
    try {
      // Button ID format: poker_join_${gameId}_${clanId}_${channelId}
      // hoặc: poker_decline_${gameId}_${clanId}_${channelId}
      if (data.button_id) {
        const parts = data.button_id.split('_');
        console.log('🔍 Button ID parts:', parts);

        if (parts.length >= 3 && parts[0] === 'poker') {
          // parts[0] = 'poker'
          // parts[1] = 'join' hoặc 'decline' hoặc 'call', 'check', 'allin'
          // parts[2] = gameId (có thể là poker_${timestamp})
          // parts[3] = clanId
          // parts[4] = channelId

          // Nếu gameId có format poker_${timestamp}, cần lấy cả 2 phần
          if (parts[2] === 'poker' && parts.length >= 4) {
            const gameId = `${parts[2]}_${parts[3]}`;
            console.log(
              '✅ Extracted gameId (poker_timestamp format):',
              gameId,
            );
            return gameId;
          } else {
            console.log('✅ Extracted gameId (simple format):', parts[2]);
            return parts[2];
          }
        }
      }

      // Fallback: tìm trong message content nếu button ID không có format mong đợi
      if (data.message && data.message.content) {
        const gameIdMatch = data.message.content.match(
          /Game ID: ([a-zA-Z0-9_]+)/,
        );
        if (gameIdMatch) {
          return gameIdMatch[1];
        }
      }

      // Fallback: tìm trong embeds
      if (
        data.message &&
        data.message.embeds &&
        data.message.embeds.length > 0
      ) {
        const embed = data.message.embeds[0];
        if (embed.description) {
          const gameIdMatch = embed.description.match(/poker_[a-zA-Z0-9_]+/);
          if (gameIdMatch) {
            return gameIdMatch[0];
          }
        }
      }

      console.log('⚠️ Không tìm thấy gameId trong button_id:', data.button_id);
      return null;
    } catch (error) {
      console.log('❌ Error extracting gameId:', error);
      return null;
    }
  }

  // Gửi response thành công
  private async sendSuccessResponse(data, message: string) {
    try {
      // TODO: Implement actual message sending
      console.log('✅ Success response:', message);
      // Ví dụ: gửi ephemeral message hoặc update message
    } catch (error) {
      console.log('❌ Error sending success response:', error);
    }
  }

  // Gửi response lỗi
  private async sendErrorResponse(data, message: string) {
    try {
      // TODO: Implement actual message sending
      console.log('❌ Error response:', message);
      // Ví dụ: gửi ephemeral message
    } catch (error) {
      console.log('❌ Error sending error response:', error);
    }
  }

  // Cập nhật invite message với trạng thái mới
  private async updateInviteMessage(data, gameId: string) {
    try {
      const responses = this.pokerService.getInviteResponses(gameId);
      const invite = this.pokerService.getGameInvite(gameId);

      if (!invite) return;

      // Tạo updated message content
      let updatedContent = `🎰 **POKER GAME INVITATION** 🎰\n\n`;
      updatedContent += `📊 **Trạng thái:**\n`;
      updatedContent += `✅ Đã tham gia: ${responses.joined.length}\n`;
      updatedContent += `❌ Từ chối: ${responses.declined.length}\n`;
      updatedContent += `⏳ Chưa phản hồi: ${responses.pending.length}\n\n`;

      const timeLeft = Math.max(
        0,
        Math.floor((invite.expiresAt.getTime() - Date.now()) / 1000),
      );
      updatedContent += `⏰ **Thời gian còn lại: ${timeLeft}s**\n`;

      if (responses.pending.length === 0) {
        updatedContent += `\n🎯 **Tất cả đã phản hồi! Game sẽ bắt đầu sớm...**`;
      }

      // TODO: Update actual message
      console.log('📝 Updated invite message:', updatedContent);
    } catch (error) {
      console.log('❌ Error updating invite message:', error);
    }
  }

  // Thông báo game đã bắt đầu
  private async notifyGameStarted(data, gameId: string) {
    try {
      // TODO: Gửi message thông báo game bắt đầu
      console.log('🎰 Game started notification for:', gameId);

      // Có thể gửi message mới hoặc update message hiện tại
      const startedMessage =
        `🎰 **GAME BẮT ĐẦU!** 🎰\n\n` +
        `🎮 Game ID: ${gameId}\n` +
        `🎯 Bài đã được phát cho tất cả người chơi!\n` +
        `💡 Sử dụng lệnh \`/poker status\` để xem trạng thái game`;

      console.log('📢 Game started message:', startedMessage);
    } catch (error) {
      console.log('❌ Error notifying game started:', error);
    }
  }
}
