import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { PokerGame } from '../../models/poker.entity';
import { User } from '../../models/user.entity';
import { MezonClientService } from '../../../mezon/services/mezon-client.service';
import {
  EButtonMessageStyle,
  EMessageComponentType,
  EMarkdownType,
  MezonClient,
} from 'mezon-sdk';

export interface Player {
  id: string;
  name: string;
  chips: number;
  seat: number;
  hole: string[];
  hasFolded: boolean;
  currentBet: number;
}

export interface Game {
  id: string;
  clanId: string;
  channelId: string;
  createdAt: Date;
  players: Player[];
  dealer: { id: 'DEALER'; hole: string[] };
  deck: string[];
  burned: string[];
  board: string[];
  pot: number;
  currentBet: number;
  round: 'waiting' | 'preflop' | 'flop' | 'turn' | 'river' | 'showdown';
  dealerButton: number;
  currentPlayerIndex: number;
  smallBlind: number;
  bigBlind: number;
  isActive: boolean;
  hasRaiseInRound: boolean; // Track if anyone has raised in current round
  betAmount: number; // Amount of money each player bet to join the game
  includeDealer: boolean; // Whether this game includes a dealer

  // --- NEW: điều phối vòng cược ---
  lastAggressorIndex: number | null; // người raise/bet gần nhất trong round
  toActIds: string[]; // danh sách playerId còn phải hành động trước khi đóng round
}

export interface GameResult {
  success: boolean;
  message?: string;
  game?: Game;
}

export interface PokerInvite {
  gameId: string;
  creatorId: string;
  clanId: string;
  channelId: string;
  messageId: string;
  mentionedUsers: string[];
  confirmedUsers: string[];
  declinedUsers: string[];
  expiresAt: Date;
  betAmount: number;
  includeDealer: boolean;
}

export interface InviteResult {
  success: boolean;
  gameId: string;
  message?: string;
}

export interface InviteResponsesSummary {
  joined: string[];
  declined: string[];
  pending: string[];
}

export interface ButtonActionResult {
  success: boolean;
  message: string;
  shouldUpdate?: boolean;
  gameStarted?: boolean;
}

@Injectable()
export class PokerService {
  private client: MezonClient;
  private activeGames: Map<string, Game> = new Map();
  private gameTimeouts: Map<string, NodeJS.Timeout> = new Map();
  private gameInvites: Map<string, PokerInvite> = new Map();
  private inviteTimeouts: Map<string, NodeJS.Timeout> = new Map();
  private playerTimeouts: Map<string, NodeJS.Timeout> = new Map(); // Timeout cho từng người chơi
  private inviteUpdateIntervals: Map<string, NodeJS.Timeout> = new Map(); // Interval cập nhật invite message
  private turnTimeouts: Map<string, NodeJS.Timeout> = new Map();
  private turnMessageIds: Map<string, string> = new Map(); // Lưu message ID của turn action
  private insufficientFundsTimeouts: Map<string, NodeJS.Timeout> = new Map(); // Timeout cho người chơi không đủ tiền
  private gameMessageIds: Map<string, string[]> = new Map(); // Lưu tất cả message IDs của game để xóa
  private roundMessageIds: Map<string, { [round: string]: string[] }> =
    new Map(); // Track tin nhắn theo từng vòng
  private readonly MAX_MESSAGES_BEFORE_CLEANUP = 5; // Số tin nhắn tối đa trước khi dọn dẹp
  private readonly SUITS = ['♠', '♥', '♦', '♣'];
  private readonly RANKS = [
    '2',
    '3',
    '4',
    '5',
    '6',
    '7',
    '8',
    '9',
    '10',
    'J',
    'Q',
    'K',
    'A',
  ];
  private readonly STARTING_CHIPS = 1000;
  private readonly SMALL_BLIND = 10;
  private readonly BIG_BLIND = 20;
  private readonly DEAL_DELAY = 5000; // 30 seconds
  private readonly INVITE_TIMEOUT = 30000; // 30 giây cho mỗi người chơi
  private readonly TURN_TIMEOUT = 30000; // 30 giây cho mỗi lượt
  private readonly REVEAL_DELAY_MS = 2000; // 2s trước khi mở mỗi street

  constructor(
    @InjectRepository(PokerGame)
    private pokerGameRepository: Repository<PokerGame>,
    @InjectRepository(User)
    private userRepository: Repository<User>,
    private mezonClientService: MezonClientService,
  ) {
    this.client = this.mezonClientService.getClient();
  }

  // Utility: find invite by gameId
  public getGameInvite(gameId: string): PokerInvite | null {
    for (const [key, invite] of this.gameInvites.entries()) {
      if (invite.gameId === gameId) {
        return invite;
      }
    }

    return null;
  }

  // Check if players have enough funds
  public async checkPlayersFunds(
    playerIds: string[],
    betAmount: number,
  ): Promise<{ success: boolean; message?: string }> {
    try {
      console.log('💰 Checking players funds:', {
        playerIds: playerIds,
        betAmount: betAmount,
      });

      const insufficientFundsPlayers: string[] = [];

      for (const playerId of playerIds) {
        if (playerId === 'DEALER') continue;

        const user = await this.userRepository.findOne({
          where: { user_id: playerId },
        });

        if (!user) {
          console.log(`❌ Player ${playerId} not found in database`);
          return {
            success: false,
            message: `Người chơi ${playerId} không tồn tại trong hệ thống`,
          };
        }

        console.log(`💰 Player ${playerId} funds check:`, {
          userAmount: user.amount,
          betAmount: betAmount,
          hasEnough: user.amount >= betAmount,
        });

        if (user.amount < betAmount) {
          insufficientFundsPlayers.push(
            user.display_name || user.username || playerId,
          );
        }
      }

      if (insufficientFundsPlayers.length > 0) {
        console.log(
          '❌ Some players have insufficient funds:',
          insufficientFundsPlayers,
        );
        return {
          success: false,
          message: `Người chơi sau không đủ tiền: ${insufficientFundsPlayers.join(', ')} (Cần: ${betAmount.toLocaleString()})`,
        };
      }

      return { success: true };
    } catch (error) {
      console.error('Error checking player funds:', error);
      return {
        success: false,
        message: 'Lỗi kiểm tra số dư người chơi',
      };
    }
  }

  public async deductPlayersFunds(
    playerIds: string[],
    betAmount: number,
  ): Promise<{ success: boolean; message?: string }> {
    try {
      for (const playerId of playerIds) {
        if (playerId === 'DEALER') continue;

        const user = await this.userRepository.findOne({
          where: { user_id: playerId },
        });

        if (user && user.amount >= betAmount) {
          const oldAmount = user.amount;
          user.amount -= betAmount;
          await this.userRepository.save(user);
        }
      }

      return { success: true };
    } catch (error) {
      console.error('Error deducting player funds:', error);
      return {
        success: false,
        message: 'Lỗi trừ tiền người chơi',
      };
    }
  }

  public async setInviteMessageId(
    gameId: string,
    messageId: string,
    clanId: string,
    channelId: string,
  ): Promise<void> {
    const invite = this.getGameInvite(gameId);
    if (invite) {
      invite.messageId = messageId;
    } else {
      console.log('❌ No invite found to set message ID for gameId:', gameId);
    }
  }

  // Utility: build responses summary for UI
  public getInviteResponses(gameId: string): InviteResponsesSummary {
    const invite = this.getGameInvite(gameId);
    if (!invite) return { joined: [], declined: [], pending: [] };

    const joined = invite.confirmedUsers.slice();
    const declined = invite.declinedUsers.slice();
    const pending = invite.mentionedUsers.filter(
      (u) => !joined.includes(u) && !declined.includes(u),
    );
    return { joined, declined, pending };
  }

  public async sendEphemeralMessage(
    userId: string,
    content: string,
    channel_id: string,
  ): Promise<void> {
    const channel = await this.client.channels.fetch(channel_id);
    await channel.sendEphemeral(userId, {
      t: content,

      mk: [
        {
          type: EMarkdownType.PRE,
          s: 0,
          e: content.length,
        },
      ],
    });
  }

  public async updateMessage(
    messageId: string,
    content: string,
    channelId: string,
  ): Promise<void> {
    const channel = await this.client.channels.fetch(channelId);
    const message = await channel.messages.fetch(messageId);
    await message.update({
      t: content,
      mk: [{ type: EMarkdownType.PRE, s: 0, e: content.length }],
    });
  }

  // Update invite message với trạng thái mới
  public async updateInviteMessage(invite: PokerInvite): Promise<void> {
    if (!invite.messageId) return;

    try {
      const responses = this.getInviteResponses(invite.gameId);
      const realPlayers = invite.mentionedUsers;
      const playerMentions = realPlayers.map((id) => `<@${id}>`).join(' ');

      const is1v1 = realPlayers.length === 1;
      const timeLeft = Math.max(
        0,
        Math.floor((invite.expiresAt.getTime() - Date.now()) / 1000),
      );

      // Tạo danh sách người chơi với trạng thái và thời gian
      const playerStatusList = realPlayers
        .map((playerId) => {
          const status = responses.joined.includes(playerId)
            ? '✅'
            : responses.declined.includes(playerId)
              ? '❌'
              : '⏳';
          const timeLeftForPlayer = Math.max(
            0,
            Math.floor((invite.expiresAt.getTime() - Date.now()) / 1000),
          );
          const isCreator = playerId === invite.creatorId;
          const statusText = isCreator ? ' (Tạo lệnh)' : '';
          return `${status} <@${playerId}>${statusText} ${responses.pending.includes(playerId) ? `(${timeLeftForPlayer}s)` : ''}`;
        })
        .join('\n');

      let updatedContent = '';

      if (is1v1) {
        updatedContent = `🎴 **Poker Invite** 

${playerMentions} chơi 1v1 với Dealer!

📊 **Chi tiết:**
- 💰 Số tiền cược: ${invite.betAmount}

📈 **Trạng thái người chơi:**
${playerStatusList}

⏰ **Game sẽ tự động bắt đầu sau ${timeLeft} giây!**`;
      } else {
        updatedContent = `🎴 **Poker Invite** 

${playerMentions} được mời chơi Texas Hold'em!

📊 **Chi tiết:**
- 👥 Người chơi: ${realPlayers.length}/8
- 💰 Số tiền cược: ${invite.betAmount}
- 🔄 Small Blind: 10, Big Blind: 20

📈 **Trạng thái người chơi:**
${playerStatusList}

⏰ **Game sẽ tự động bắt đầu sau ${timeLeft} giây!**`;
      }
      const components = [
        {
          components: [
            {
              id: `poker_join_${invite.gameId}_${invite.clanId}_${invite.channelId}`,
              type: EMessageComponentType.BUTTON,
              component: {
                label: '🎯 Tham gia',
                style: EButtonMessageStyle.SUCCESS,
              },
            },
            {
              id: `poker_decline_${invite.gameId}_${invite.clanId}_${invite.channelId}`,
              type: EMessageComponentType.BUTTON,
              component: {
                label: '❌ Từ chối',
                style: EButtonMessageStyle.DANGER,
              },
            },
          ],
        },
      ];

      await this.editChannelMessage(
        invite.clanId,
        invite.channelId,
        invite.messageId,
        updatedContent,
        components,
      );
    } catch (error) {
      console.error('Error updating invite message:', error);
    }
  }

  public async handleButtonClick(
    userId: string,
    action: 'poker_join' | 'poker_decline',
    gameId: string,
    channelId: string,
    messageId: string,
    clanId: string,
  ): Promise<ButtonActionResult> {
    const invite = this.getGameInvite(gameId);
    if (!invite) {
      return {
        success: false,
        message: 'Invite không tồn tại hoặc đã hết hạn',
      };
    }

    if (userId === invite.creatorId) {
      return {
        success: false,
        message: 'Bạn đã tự động tham gia game rồi!',
      };
    }

    const gameKey = `${clanId}_${channelId}`;
    const playerTimeoutKey = `${gameKey}_${userId}`;
    const playerTimeout = this.playerTimeouts.get(playerTimeoutKey);
    if (playerTimeout) {
      clearTimeout(playerTimeout);
      this.playerTimeouts.delete(playerTimeoutKey);
    }

    if (action === 'poker_join') {
      if (!invite.confirmedUsers.includes(userId)) {
        invite.confirmedUsers.push(userId);
        await this.sendEphemeralMessage(userId, 'Đã tham gia game', channelId);
      }
      invite.declinedUsers = invite.declinedUsers.filter((u) => u !== userId);
    } else if (action === 'poker_decline') {
      if (!invite.declinedUsers.includes(userId)) {
        invite.declinedUsers.push(userId);
        await this.sendEphemeralMessage(
          userId,
          'Đã từ chối tham gia',
          channelId,
        );
      }
      invite.confirmedUsers = invite.confirmedUsers.filter((u) => u !== userId);
    }
    const pendingPlayers = invite.mentionedUsers.filter(
      (id) =>
        !invite.confirmedUsers.includes(id) &&
        !invite.declinedUsers.includes(id),
    );
    if (pendingPlayers.length === 0 && invite.confirmedUsers.length >= 1) {
      const gameKey = `${clanId}_${channelId}`;
      const timeout = this.inviteTimeouts.get(gameKey);
      if (timeout) {
        clearTimeout(timeout);
        this.inviteTimeouts.delete(gameKey);
      }
      await this.startGameFromInvite(gameKey, messageId);

      return {
        success: true,
        message:
          action === 'poker_join' ? 'Đã tham gia game' : 'Đã từ chối tham gia',
        shouldUpdate: true,
        gameStarted: true,
      };
    }
    await this.updateInviteMessage(invite);

    return {
      success: true,
      message:
        action === 'poker_join' ? 'Đã tham gia game' : 'Đã từ chối tham gia',
      shouldUpdate: true,
      gameStarted: false,
    };
  }

  async createInvite(
    creatorId: string,
    clanId: string,
    channelId: string,
    messageId: string,
    allPlayers: string[],
    betAmount: number = 1000,
    includeDealer: boolean = true,
  ): Promise<InviteResult> {
    const gameKey = `${clanId}_${channelId}`;

    // Kiểm tra xem đã có game active hoặc invite chưa
    if (this.activeGames.has(gameKey) || this.gameInvites.has(gameKey)) {
      return {
        success: false,
        gameId: '',
        message: 'Đã có game hoặc invite đang diễn ra trong channel này',
      };
    }

    const gameId = `poker_${Date.now()}`;

    const realPlayers = allPlayers.filter((playerId) => playerId !== 'DEALER');

    const invite: PokerInvite = {
      gameId,
      creatorId,
      clanId,
      channelId,
      messageId,
      mentionedUsers: realPlayers, // Chỉ những người chọi thật
      confirmedUsers: [creatorId], // Người tạo lệnh tự động tham gia
      declinedUsers: [],
      expiresAt: new Date(Date.now() + this.INVITE_TIMEOUT),
      betAmount,
      includeDealer,
    };

    this.gameInvites.set(gameKey, invite);

    // Tạo timeout cho từng người chơi (trừ người tạo lệnh vì họ đã tự động tham gia)
    for (const playerId of realPlayers) {
      if (playerId !== creatorId) {
        const playerTimeoutKey = `${gameKey}_${playerId}`;
        const timeout = setTimeout(async () => {
          console.log(
            '⏰ Player timeout triggered for:',
            playerId,
            'in gameKey:',
            gameKey,
          );
          await this.handlePlayerTimeout(gameKey, playerId);
        }, this.INVITE_TIMEOUT);

        this.playerTimeouts.set(playerTimeoutKey, timeout);
      }
    }

    // Cập nhật message invite mỗi 10 giây để hiển thị countdown (giảm spam)
    const updateInterval = setInterval(async () => {
      const currentInvite = this.gameInvites.get(gameKey);
      if (!currentInvite) {
        clearInterval(updateInterval);
        this.inviteUpdateIntervals.delete(gameKey);
        return;
      }

      // Chỉ cập nhật nếu còn thời gian > 0 và có người chưa phản hồi
      const timeLeft = Math.max(
        0,
        Math.floor((currentInvite.expiresAt.getTime() - Date.now()) / 1000),
      );
      const responses = this.getInviteResponses(currentInvite.gameId);

      if (timeLeft > 0 && responses.pending.length > 0) {
        await this.updateInviteMessage(currentInvite);
      } else {
        // Dừng interval nếu hết thời gian hoặc tất cả đã phản hồi
        clearInterval(updateInterval);
        this.inviteUpdateIntervals.delete(gameKey);
      }
    }, 10000); // Tăng từ 5s lên 10s

    this.inviteUpdateIntervals.set(gameKey, updateInterval);

    // Set timeout chung để start game sau khi tất cả timeout
    const gameTimeout = setTimeout(async () => {
      console.log('⏰ Game timeout triggered for gameKey:', gameKey);
      await this.startGameFromInvite(gameKey);
    }, this.INVITE_TIMEOUT);

    this.inviteTimeouts.set(gameKey, gameTimeout);

    return {
      success: true,
      gameId,
      message: 'Invite đã được tạo',
    };
  }

  // Xử lý khi người chơi hết thời gian phản hồi
  private async handlePlayerTimeout(
    gameKey: string,
    playerId: string,
  ): Promise<void> {
    const invite = this.gameInvites.get(gameKey);
    if (!invite) return;

    // Xóa player khỏi danh sách pending nếu chưa confirm
    if (
      !invite.confirmedUsers.includes(playerId) &&
      !invite.declinedUsers.includes(playerId)
    ) {
      // Thêm vào declined users
      invite.declinedUsers.push(playerId);

      console.log('⏰ Player timeout - moved to declined:', playerId);

      // Gửi thông báo cho người chơi
      try {
        await this.sendEphemeralMessage(
          playerId,
          '⏰ Hết thời gian phản hồi! Bạn đã bị loại khỏi game.',
          invite.channelId,
        );
      } catch (error) {
        console.error('Error sending timeout message:', error);
      }

      await this.updateInviteMessage(invite);
    }

    const playerTimeoutKey = `${gameKey}_${playerId}`;
    const timeout = this.playerTimeouts.get(playerTimeoutKey);
    if (timeout) {
      clearTimeout(timeout);
      this.playerTimeouts.delete(playerTimeoutKey);
    }
  }

  async handleInviteResponse(
    gameId: string,
    clanId: string,
    channelId: string,
    userId: string,
    response: 'join' | 'decline',
  ): Promise<GameResult> {
    const gameKey = `${clanId}_${channelId}`;
    const invite = this.gameInvites.get(gameKey);

    if (!invite || invite.gameId !== gameId) {
      return {
        success: false,
        message: 'Invite không tồn tại hoặc đã hết hạn',
      };
    }

    if (response === 'join') {
      if (
        !invite.confirmedUsers.includes(userId) &&
        !invite.declinedUsers.includes(userId)
      ) {
        invite.confirmedUsers.push(userId);
        // Xóa khỏi declined nếu có
        const declineIndex = invite.declinedUsers.indexOf(userId);
        if (declineIndex > -1) {
          invite.declinedUsers.splice(declineIndex, 1);
        }
      }
    } else {
      if (
        !invite.declinedUsers.includes(userId) &&
        !invite.confirmedUsers.includes(userId)
      ) {
        invite.declinedUsers.push(userId);
      }
    }

    return {
      success: true,
      message: `Đã ${response === 'join' ? 'tham gia' : 'từ chối'}`,
    };
  }

  private async startGameFromInvite(
    gameKey: string,
    messageId?: string | undefined,
  ): Promise<void> {
    const invite = this.gameInvites.get(gameKey);
    if (!invite) {
      return;
    }

    console.log('🎮 startGameFromInvite called:', invite);

    this.gameInvites.delete(gameKey);

    const timeout = this.inviteTimeouts.get(gameKey);
    if (timeout) {
      clearTimeout(timeout);
      this.inviteTimeouts.delete(gameKey);
    }

    const updateInterval = this.inviteUpdateIntervals.get(gameKey);
    if (updateInterval) {
      clearInterval(updateInterval);
      this.inviteUpdateIntervals.delete(gameKey);
    }

    // Nếu không có ai confirm, hủy game
    if (invite.confirmedUsers.length === 0) {
      try {
        if (invite.messageId) {
          await this.editChannelMessage(
            invite.clanId,
            invite.channelId,
            invite.messageId,
            `❌ **Game đã bị hủy**\n\nKhông có ai tham gia game.`,
            [], // Không có components nữa
          );
        } else {
          await this.sendChannelMessage(
            invite.clanId,
            invite.channelId,
            `❌ Không có ai tham gia game. Game đã bị hủy.`,
          );
        }
      } catch (error) {
        console.error('Lỗi gửi thông báo:', error);
      }
      return;
    }

    // Logic xử lý players dựa trên includeDealer
    let finalPlayers = invite.confirmedUsers;

    if (invite.includeDealer && invite.confirmedUsers.length === 1) {
      // Nếu có dealer và chỉ có 1 người: tạo game 1v1 với Dealer
      finalPlayers = [...invite.confirmedUsers, 'DEALER'];
      console.log('Tạo game 1v1 với Dealer:', finalPlayers);
    } else if (!invite.includeDealer && invite.confirmedUsers.length < 2) {
      // Nếu không có dealer và ít hơn 2 người: hủy game
      try {
        if (invite.messageId) {
          await this.editChannelMessage(
            invite.clanId,
            invite.channelId,
            invite.messageId,
            `❌ **Game đã bị hủy**\n\nKhông đủ người chơi để bắt đầu game không có dealer (tối thiểu 2 người).\nHiện tại: ${invite.confirmedUsers.length} người`,
            [], // Không có components nữa
          );
        } else {
          await this.sendChannelMessage(
            invite.clanId,
            invite.channelId,
            `❌ Không đủ người chơi để bắt đầu game không có dealer (tối thiểu 2 người). Hiện tại: ${invite.confirmedUsers.length} người`,
          );
        }
      } catch (error) {
        console.error('Lỗi gửi thông báo:', error);
      }
      return;
    } else if (invite.includeDealer && invite.confirmedUsers.length < 2) {
      // Nếu có dealer nhưng không có người chơi nào: hủy game
      try {
        if (invite.messageId) {
          await this.editChannelMessage(
            invite.clanId,
            invite.channelId,
            invite.messageId,
            `❌ **Game đã bị hủy**\n\nKhông đủ người chơi để bắt đầu game (tối thiểu 2 người).\nHiện tại: ${invite.confirmedUsers.length} người`,
            [], // Không có components nữa
          );
        } else {
          await this.sendChannelMessage(
            invite.clanId,
            invite.channelId,
            `❌ Không đủ người chơi để bắt đầu game (tối thiểu 2 người). Hiện tại: ${invite.confirmedUsers.length} người`,
          );
        }
      } catch (error) {
        console.error('Lỗi gửi thông báo:', error);
      }
      return;
    }

    try {
      const game = await this.startGame(
        invite.creatorId,
        invite.clanId,
        invite.channelId,
        finalPlayers,
        invite.betAmount,
        invite.includeDealer,
      );

      // Update message invite ban đầu thay vì gửi message mới
      if (invite.messageId) {
        await this.editChannelMessage(
          invite.clanId,
          invite.channelId,
          invite.messageId,
          `🎮 **Game đã bắt đầu!**\n\n👥 Người chơi: ${finalPlayers.filter((p) => p !== 'DEALER').length} người\n💰 Tiền cược: ${invite.betAmount.toLocaleString()} 🪙\n\n🃏 Game đang diễn ra...`,
          [], // Không có components nữa
        );
      } else {
        // Fallback nếu không có messageId
        await this.sendChannelMessage(
          invite.clanId,
          invite.channelId,
          `🎮 Game #${game.id} đã bắt đầu với ${finalPlayers.length} người chơi!`,
        );
      }
    } catch (error) {
      console.error('Lỗi tạo game từ invite:', error);
    }
  }

  async startGame(
    creatorId: string,
    clanId: string,
    channelId: string,
    playerIds: string[],
    betAmount: number = 1000,
    includeDealer: boolean = true,
  ): Promise<Game> {
    const gameKey = `${clanId}_${channelId}`;
    console.log('🎮 startGame called:', {
      creatorId,
      clanId,
      channelId,
      playerIds,
      gameKey,
    });

    if (this.activeGames.has(gameKey)) {
      console.log('❌ Game already exists for key:', gameKey);
      throw new Error('Đã có game đang chạy trong channel này');
    }

    const deck = this.createDeck();
    this.shuffleDeck(deck);

    // Tạo danh sách người chơi với tên hiển thị từ Mezon nếu có
    const players: Player[] = [];
    console.log('🎮 Creating players for game:', playerIds);

    for (let index = 0; index < playerIds.length; index++) {
      const id = playerIds[index];
      let displayName = `Player${index + 1}`;

      try {
        if (id !== 'DEALER') {
          // Thử lấy từ database trước
          try {
            const dbUser = await this.userRepository.findOne({
              where: { user_id: id },
            });
            if (dbUser && (dbUser.display_name || dbUser.username)) {
              displayName = (dbUser.display_name || dbUser.username) as string;
              console.log(`✅ Found user ${id} in database: ${displayName}`);
            } else {
              // Fallback to Mezon API
              const client = this.mezonClientService.getClient();
              console.log(`🔍 Fetching user ${id} from clan ${clanId}`);
              const clan = client.clans.get(clanId);
              console.log(`🔍 Clan found:`, !!clan);

              if (clan?.users?.fetch) {
                const user = await clan.users.fetch(id);
                console.log(`🔍 User fetch result:`, user);

                if (user) {
                  displayName = (user.display_name ||
                    user.username ||
                    displayName) as string;
                  console.log(
                    `✅ Fetched user ${id} from Mezon: ${displayName}`,
                  );
                } else {
                  console.log(
                    `⚠️ User fetch returned null/undefined for ${id}`,
                  );
                }
              } else {
                console.log(`⚠️ Clan or users.fetch not available for ${id}`);
              }
            }
          } catch (dbError) {
            console.log(`❌ Error fetching user ${id} from database:`, dbError);
            // Fallback to Mezon API
            const client = this.mezonClientService.getClient();
            const clan = client.clans.get(clanId);

            if (clan?.users?.fetch) {
              const user = await clan.users.fetch(id);
              if (user) {
                displayName = (user.display_name ||
                  user.username ||
                  displayName) as string;
                console.log(
                  `✅ Fetched user ${id} from Mezon fallback: ${displayName}`,
                );
              }
            }
          }
        } else {
          displayName = 'DEALER';
        }
      } catch (e) {
        console.log(`❌ Error fetching user ${id}:`, e);
        // fallback giữ nguyên displayName mặc định
      }

      const player = {
        id,
        name: displayName,
        chips: betAmount, // Use bet amount as starting chips
        seat: index,
        hole: [],
        hasFolded: false,
        currentBet: 0,
      };

      players.push(player);
      console.log(`👤 Created player:`, player);
    }

    // Chỉ tạo dealer nếu includeDealer = true
    const dealer = includeDealer
      ? { id: 'DEALER' as const, hole: [] as string[] }
      : { id: 'DEALER' as const, hole: [] as string[] }; // Placeholder, sẽ không được sử dụng

    // Tính pot ban đầu = tổng tiền cược của tất cả người chơi thật (loại trừ DEALER)
    const realPlayersCount = playerIds.filter((id) => id !== 'DEALER').length;
    const initialPot = realPlayersCount * betAmount;

    console.log('💰 Initial Pot Calculation:', {
      playerIds: playerIds,
      realPlayersCount: realPlayersCount,
      betAmount: betAmount,
      initialPot: initialPot,
    });

    const game: Game = {
      id: `poker_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
      clanId,
      channelId,
      createdAt: new Date(),
      players,
      dealer,
      deck,
      burned: [],
      board: [],
      pot: initialPot, // Pot bằng tổng tiền cược của tất cả người chơi
      currentBet: 0,
      round: 'waiting', // Chờ phát bài
      dealerButton: 0,
      currentPlayerIndex: 0,
      smallBlind: this.SMALL_BLIND,
      bigBlind: this.BIG_BLIND,
      isActive: true,
      hasRaiseInRound: false,
      betAmount, // Store the bet amount used for this game
      includeDealer, // Store whether this game includes a dealer
      lastAggressorIndex: null,
      toActIds: [],
    };

    try {
      // Deduct money from all real players
      const realPlayers = playerIds.filter((id) => id !== 'DEALER');
      const deductResult = await this.deductPlayersFunds(
        realPlayers,
        betAmount,
      );

      if (!deductResult.success) {
        throw new Error(
          deductResult.message || 'Failed to deduct player funds',
        );
      }

      // Thông báo về việc trừ tiền
      const realPlayerNames = game.players
        .filter((p) => p.id !== 'DEALER')
        .map((p) => p.name)
        .join(', ');

      console.log(
        `✅ Successfully deducted ${betAmount.toLocaleString()} from ${realPlayers.length} players`,
      );

      this.activeGames.set(gameKey, game);
      console.log('✅ Game created and stored:', {
        gameKey: gameKey,
        gameId: game.id,
        isActive: game.isActive,
        playersCount: game.players.length,
        totalActiveGames: this.activeGames.size,
        betAmount: betAmount,
      });

      await this.saveGameToDatabase(game);

      // Tạo timeout để phát bài sau 30 giây
      const timeout = setTimeout(async () => {
        console.log('⏰ Deal cards timeout triggered for gameKey:', gameKey);
        await this.dealCardsAndStartGame(gameKey);
      }, this.DEAL_DELAY);

      this.gameTimeouts.set(gameKey, timeout);

      return game;
    } catch (error) {
      console.error('❌ Error in startGame:', error);
      // Xóa game khỏi Map nếu có lỗi
      this.activeGames.delete(gameKey);
      throw error;
    }
  }

  async getActiveGame(clanId: string, channelId: string): Promise<Game | null> {
    const gameKey = `${clanId}_${channelId}`;
    console.log('🔍 Looking for active game with key:', gameKey);
    console.log(
      '📋 Available active games:',
      Array.from(this.activeGames.keys()),
    );

    const game = this.activeGames.get(gameKey);
    console.log('🎮 Found game:', game ? 'Yes' : 'No');

    if (game) {
      console.log('🎮 Game details:', {
        id: game.id,
        isActive: game.isActive,
        round: game.round,
        playersCount: game.players.length,
      });
    }

    if (!game || !game.isActive) {
      console.log('❌ No active game found for key:', gameKey);
      return null;
    }

    return game;
  }

  async makeBet(
    clanId: string,
    channelId: string,
    playerId: string,
    amount: number,
  ): Promise<GameResult> {
    const game = await this.getActiveGame(clanId, channelId);
    if (!game) {
      return { success: false, message: 'Không có game nào đang diễn ra' };
    }

    const currentPlayer = game.players[game.currentPlayerIndex];
    if (currentPlayer.id !== playerId) {
      return { success: false, message: 'Không phải lượt của bạn' };
    }

    if (currentPlayer.hasFolded) {
      return { success: false, message: 'Bạn đã fold' };
    }

    if (amount <= 0 || amount > currentPlayer.chips) {
      return { success: false, message: 'Số tiền không hợp lệ' };
    }

    const totalBet = currentPlayer.currentBet + amount;
    if (totalBet <= game.currentBet) {
      return { success: false, message: 'Bet phải lớn hơn current bet' };
    }

    // Thực hiện bet
    currentPlayer.chips -= amount;
    currentPlayer.currentBet += amount;
    game.pot += amount;
    game.currentBet = totalBet;

    // --- NEW: đánh dấu bet/raise & reset người cần hành động
    game.hasRaiseInRound = true;
    game.lastAggressorIndex = game.currentPlayerIndex;
    this.setToActAfterRaise(game, playerId);

    await this.saveGameToDatabase(game);
    await this.moveToNextPlayer(game);

    return { success: true, message: `Bet ${amount}`, game };
  }

  async makeRaise(
    clanId: string,
    channelId: string,
    playerId: string,
    toTotal: number,
  ): Promise<GameResult> {
    const game = await this.getActiveGame(clanId, channelId);
    if (!game) {
      return { success: false, message: 'Không có game nào đang diễn ra' };
    }

    const currentPlayer = game.players[game.currentPlayerIndex];
    if (currentPlayer.id !== playerId) {
      return { success: false, message: 'Không phải lượt của bạn' };
    }

    if (currentPlayer.hasFolded) {
      return { success: false, message: 'Bạn đã fold' };
    }

    const amountToAdd = toTotal - currentPlayer.currentBet;
    if (amountToAdd <= 0 || amountToAdd > currentPlayer.chips) {
      return { success: false, message: 'Số tiền raise không hợp lệ' };
    }

    if (toTotal <= game.currentBet) {
      return { success: false, message: 'Raise phải lớn hơn current bet' };
    }

    // Thực hiện raise
    currentPlayer.chips -= amountToAdd;
    currentPlayer.currentBet = toTotal;
    game.pot += amountToAdd;
    game.currentBet = toTotal;
    game.hasRaiseInRound = true; // Mark that someone has raised in this round

    // --- NEW: ghi nhận aggressor & bắt mọi người khác phải hành động lại
    game.lastAggressorIndex = game.currentPlayerIndex;
    this.setToActAfterRaise(game, playerId);

    await this.saveGameToDatabase(game);
    await this.moveToNextPlayer(game);

    return { success: true, message: `Raise to ${toTotal}`, game };
  }

  async makeCall(
    clanId: string,
    channelId: string,
    playerId: string,
  ): Promise<GameResult> {
    const game = await this.getActiveGame(clanId, channelId);
    if (!game) {
      return { success: false, message: 'Không có game nào đang diễn ra' };
    }

    const currentPlayer = game.players[game.currentPlayerIndex];
    if (currentPlayer.id !== playerId) {
      return { success: false, message: 'Không phải lượt của bạn' };
    }

    if (currentPlayer.hasFolded) {
      return { success: false, message: 'Bạn đã fold' };
    }

    const amountToCall = game.currentBet - currentPlayer.currentBet;
    if (amountToCall <= 0) {
      return { success: false, message: 'Không có gì để call' };
    }

    // Kiểm tra tiền từ database
    const user = await this.userRepository.findOne({
      where: { user_id: playerId },
    });
    const userAmount = user?.amount || 0;

    if (userAmount < amountToCall) {
      // Gửi thông báo riêng cho user về tình trạng tài chính
      await this.sendPrivateMessage(
        playerId,
        `❌ **Không đủ tiền để call!**\n\n💰 Số tiền cần: ${amountToCall.toLocaleString()} 🪙\n💳 Số tiền bạn có: ${userAmount.toLocaleString()} 🪙\n📉 Thiếu: ${(amountToCall - userAmount).toLocaleString()} 🪙\n\n💡 Bạn có thể fold hoặc kiếm thêm tiền để tiếp tục!`,
        game.clanId,
        game.channelId,
      );

      return {
        success: false,
        message: `Không đủ tiền để call! Cần: ${amountToCall.toLocaleString()} 🪙, Có: ${userAmount.toLocaleString()} 🪙`,
      };
    }

    // Trừ tiền từ database
    if (user) {
      user.amount -= amountToCall;
      await this.userRepository.save(user);
    }

    // Thực hiện call
    currentPlayer.chips += amountToCall; // Thêm vào chips để tính toán
    currentPlayer.currentBet += amountToCall;
    game.pot += amountToCall;

    await this.saveGameToDatabase(game);

    // --- NEW: người chơi này đã hành động xong ở round hiện tại
    this.removeFromToAct(game, playerId);

    // Xóa turn message ID khi người chơi đã hành động
    const gameKey = `${game.clanId}_${game.channelId}`;
    this.turnMessageIds.delete(gameKey);

    // Xóa insufficient funds timeout vì đã call thành công
    const timeoutKey = `insufficient_${gameKey}_${playerId}`;
    const insufficientTimeout = this.insufficientFundsTimeouts.get(timeoutKey);
    if (insufficientTimeout) {
      clearTimeout(insufficientTimeout);
      this.insufficientFundsTimeouts.delete(timeoutKey);
    }

    // Xóa tin nhắn cũ trước khi gửi action message
    await this.cleanupMessagesForNewTurn(game.clanId, game.channelId);

    // Gửi thông báo action trong channel
    await this.sendChannelMessage(
      game.clanId,
      game.channelId,
      `💰 **${currentPlayer.name}** CALL ${amountToCall.toLocaleString()} 🪙\n\n🎯 Pot: ${game.pot.toLocaleString()} 🪙 | Mức cược: ${game.currentBet.toLocaleString()} 🪙`,
    );

    await this.moveToNextPlayer(game);

    return {
      success: true,
      message: `Call ${amountToCall.toLocaleString()} 🪙`,
      game,
    };
  }

  async makeCheck(
    clanId: string,
    channelId: string,
    playerId: string,
  ): Promise<GameResult> {
    const game = await this.getActiveGame(clanId, channelId);
    if (!game) {
      return { success: false, message: 'Không có game nào đang diễn ra' };
    }

    const currentPlayer = game.players[game.currentPlayerIndex];
    if (currentPlayer.id !== playerId) {
      return { success: false, message: 'Không phải lượt của bạn' };
    }

    if (currentPlayer.hasFolded) {
      return { success: false, message: 'Bạn đã fold' };
    }

    console.log('🔍 Check validation:', {
      playerId: playerId,
      currentPlayerBet: currentPlayer.currentBet,
      gameCurrentBet: game.currentBet,
      canCheck: currentPlayer.currentBet >= game.currentBet,
    });

    if (currentPlayer.currentBet < game.currentBet) {
      return {
        success: false,
        message: `Không thể check, phải call hoặc fold (Bạn: ${currentPlayer.currentBet}, Cần: ${game.currentBet})`,
      };
    }

    // Check không làm gì cả, chỉ chuyển lượt
    await this.saveGameToDatabase(game);

    // --- NEW ---
    this.removeFromToAct(game, playerId);

    // Xóa turn message ID khi người chơi đã hành động
    const gameKey = `${game.clanId}_${game.channelId}`;
    this.turnMessageIds.delete(gameKey);

    // Xóa tin nhắn cũ trước khi gửi action message
    await this.cleanupMessagesForNewTurn(game.clanId, game.channelId);

    // Gửi thông báo action trong channel
    await this.sendChannelMessage(
      game.clanId,
      game.channelId,
      `✅ **${currentPlayer.name}** CHECK\n\n🎯 Pot: ${game.pot.toLocaleString()} 🪙 | Mức cược: ${game.currentBet.toLocaleString()} 🪙`,
    );

    await this.moveToNextPlayer(game);

    return { success: true, message: 'Check', game };
  }

  async makeFold(
    clanId: string,
    channelId: string,
    playerId: string,
  ): Promise<GameResult> {
    const game = await this.getActiveGame(clanId, channelId);
    if (!game) {
      return { success: false, message: 'Không có game nào đang diễn ra' };
    }

    const currentPlayer = game.players[game.currentPlayerIndex];
    if (currentPlayer.id !== playerId) {
      return { success: false, message: 'Không phải lượt của bạn' };
    }

    if (currentPlayer.hasFolded) {
      return { success: false, message: 'Bạn đã fold rồi' };
    }

    // Thực hiện fold
    currentPlayer.hasFolded = true;

    await this.saveGameToDatabase(game);

    // --- NEW ---
    this.removeFromToAct(game, playerId);

    // Xóa turn message ID khi người chơi đã hành động
    const gameKey = `${game.clanId}_${game.channelId}`;
    this.turnMessageIds.delete(gameKey);

    // Xóa tin nhắn cũ trước khi gửi action message
    await this.cleanupMessagesForNewTurn(game.clanId, game.channelId);

    // Gửi thông báo action trong channel
    await this.sendChannelMessage(
      game.clanId,
      game.channelId,
      `📄 **${currentPlayer.name}** FOLD\n\n🎯 Pot: ${game.pot.toLocaleString()} 🪙 | Mức cược: ${game.currentBet.toLocaleString()} 🪙`,
    );

    await this.moveToNextPlayer(game);

    return { success: true, message: 'Fold', game };
  }

  async makeRaiseByBetAmount(
    clanId: string,
    channelId: string,
    playerId: string,
  ): Promise<GameResult> {
    const game = await this.getActiveGame(clanId, channelId);
    if (!game) {
      return { success: false, message: 'Không có game nào đang diễn ra' };
    }

    const currentPlayer = game.players[game.currentPlayerIndex];
    if (currentPlayer.id !== playerId) {
      return { success: false, message: 'Không phải lượt của bạn' };
    }

    if (currentPlayer.hasFolded) {
      return { success: false, message: 'Bạn đã fold' };
    }

    // Tính toán raise amount = bet amount ban đầu
    const raiseAmount = game.betAmount;
    const newTotalBet = game.currentBet + raiseAmount;
    const amountToAdd = newTotalBet - currentPlayer.currentBet;

    if (amountToAdd <= 0) {
      return {
        success: false,
        message: 'Không thể raise, số tiền không hợp lệ',
      };
    }

    // Kiểm tra tiền từ database
    const user = await this.userRepository.findOne({
      where: { user_id: playerId },
    });
    const userAmount = user?.amount || 0;

    if (userAmount < amountToAdd) {
      // Gửi thông báo riêng cho user về tình trạng tài chính
      await this.sendPrivateMessage(
        playerId,
        `❌ **Không đủ tiền để raise!**\n\n💰 Số tiền cần: ${amountToAdd.toLocaleString()} 🪙\n💳 Số tiền bạn có: ${userAmount.toLocaleString()} 🪙\n📉 Thiếu: ${(amountToAdd - userAmount).toLocaleString()} 🪙\n\n💡 Bạn có thể call, fold hoặc kiếm thêm tiền để raise!`,
        game.clanId,
        game.channelId,
      );

      return {
        success: false,
        message: `Không đủ tiền để raise! Cần: ${amountToAdd.toLocaleString()} 🪙, Có: ${userAmount.toLocaleString()} 🪙`,
      };
    }

    // Trừ tiền từ database
    if (user) {
      user.amount -= amountToAdd;
      await this.userRepository.save(user);
    }

    // Thực hiện raise
    currentPlayer.chips += amountToAdd; // Thêm vào chips để tính toán
    currentPlayer.currentBet = newTotalBet;
    game.pot += amountToAdd;
    game.currentBet = newTotalBet;
    game.hasRaiseInRound = true;

    // --- NEW: ghi nhận aggressor & bắt mọi người khác phải hành động lại
    game.lastAggressorIndex = game.currentPlayerIndex;
    this.setToActAfterRaise(game, playerId);

    await this.saveGameToDatabase(game);

    // Xóa tin nhắn cũ trước khi gửi action message
    await this.cleanupMessagesForNewTurn(game.clanId, game.channelId);

    // Gửi thông báo raise trong channel
    await this.sendChannelMessage(
      game.clanId,
      game.channelId,
      `📈 **${currentPlayer.name}** RAISE +${amountToAdd.toLocaleString()} 🪙 (Total: ${newTotalBet.toLocaleString()} 🪙)\n\n🎯 Pot: ${game.pot.toLocaleString()} 🪙 | Mức cược: ${game.currentBet.toLocaleString()} 🪙`,
    );

    // Xóa turn message ID khi người chơi đã hành động
    const gameKey = `${game.clanId}_${game.channelId}`;
    this.turnMessageIds.delete(gameKey);

    // Xóa insufficient funds timeout vì đã raise thành công
    const timeoutKey = `insufficient_${gameKey}_${playerId}`;
    const insufficientTimeout = this.insufficientFundsTimeouts.get(timeoutKey);
    if (insufficientTimeout) {
      clearTimeout(insufficientTimeout);
      this.insufficientFundsTimeouts.delete(timeoutKey);
    }

    await this.moveToNextPlayer(game);

    return {
      success: true,
      message: `Raise +${raiseAmount.toLocaleString()} 🪙 (Total: ${newTotalBet.toLocaleString()} 🪙)`,
      game,
    };
  }

  async makeAllIn(
    clanId: string,
    channelId: string,
    playerId: string,
  ): Promise<GameResult> {
    const game = await this.getActiveGame(clanId, channelId);
    if (!game) {
      return { success: false, message: 'Không có game nào đang diễn ra' };
    }

    const currentPlayer = game.players[game.currentPlayerIndex];
    if (currentPlayer.id !== playerId) {
      return { success: false, message: 'Không phải lượt của bạn' };
    }

    if (currentPlayer.hasFolded) {
      return { success: false, message: 'Bạn đã fold' };
    }

    // Lấy số tiền từ database user thay vì từ chips trong game
    const user = await this.userRepository.findOne({
      where: { user_id: playerId },
    });

    const userAmount = user?.amount || 0;
    if (userAmount <= 0) {
      return { success: false, message: 'Bạn không có tiền để all-in' };
    }

    // Thực hiện all-in với toàn bộ số tiền của user
    const allInAmount = userAmount;
    const newPlayerBet = currentPlayer.currentBet + allInAmount;

    // Trừ toàn bộ tiền từ database user
    if (user) {
      user.amount = 0;
      await this.userRepository.save(user);
    }

    // Cập nhật game state
    currentPlayer.chips += allInAmount; // Thêm tiền vào chips để tính toán
    currentPlayer.currentBet = newPlayerBet;
    game.pot += allInAmount;

    // Cập nhật current bet nếu all-in cao hơn
    if (newPlayerBet > game.currentBet) {
      game.currentBet = newPlayerBet;
      game.hasRaiseInRound = true;
      // All-in là raise, mọi người khác phải hành động lại
      game.lastAggressorIndex = game.currentPlayerIndex;
      this.setToActAfterRaise(game, playerId);

      // Kiểm tra và xử lý những người chơi không đủ tiền để call all-in
      await this.handleAllInInsufficientFunds(game, playerId);
    } else {
      // All-in như call, chỉ xóa khỏi toAct
      this.removeFromToAct(game, playerId);
    }

    await this.saveGameToDatabase(game);

    // Xóa tin nhắn cũ trước khi gửi action message
    await this.cleanupMessagesForNewTurn(game.clanId, game.channelId);

    // Thông báo all-in trong channel
    await this.sendChannelMessage(
      game.clanId,
      game.channelId,
      `🔥 **${currentPlayer.name} ALL-IN ${allInAmount.toLocaleString()} 🪙!**\n\n💰 Pot hiện tại: ${game.pot.toLocaleString()} 🪙\n📈 Mức cược: ${game.currentBet.toLocaleString()} 🪙\n\n⚡ Các người chơi khác cần quyết định: Call, Fold hoặc All-in!`,
    );

    // Xóa turn message ID khi người chơi đã hành động
    const gameKey = `${game.clanId}_${game.channelId}`;
    this.turnMessageIds.delete(gameKey);

    await this.moveToNextPlayer(game);

    return {
      success: true,
      message: `All-in ${allInAmount.toLocaleString()} 🪙!`,
      game,
    };
  }

  private async moveToNextPlayer(game: Game): Promise<void> {
    const gameKey = `${game.clanId}_${game.channelId}`;
    this.clearTurnTimeout(gameKey);

    // 1) Nếu chỉ còn 1 người chưa fold => kết thúc hand sớm
    let activePlayers = game.players.filter((p) => !p.hasFolded);
    if (activePlayers.length === 1) {
      const winner = activePlayers[0];
      await this.awardPotAndRotate(game, [winner.id]);
      return;
    }

    // 2) Kiểm tra những người KHÔNG ĐỦ tiền nhưng KHÔNG tự động fold ngay
    // Chỉ thông báo và cho timeout, người chơi vẫn có cơ hội tự quyết định
    const insufficient = activePlayers.filter(
      (p) => p.chips < game.currentBet - p.currentBet,
    );
    if (insufficient.length > 0) {
      console.log(
        '⚠️ Found players with insufficient chips (but not auto-folding):',
        insufficient.map((p) => ({
          id: p.id,
          name: p.name,
          chips: p.chips,
          needed: game.currentBet - p.currentBet,
        })),
      );
      // Những người chơi này sẽ được xử lý qua manual actions
    }

    // 3) Kiểm tra điều kiện đóng round:
    const allMatched = activePlayers.every(
      (p) => p.currentBet === game.currentBet,
    );
    if (game.toActIds.length === 0 && allMatched) {
      await this.advanceToNextRound(game);
      return;
    }

    // 4) Chuyển lượt cho người TIẾP THEO còn phải hành động
    const nextIdx = this.findNextActorIndex(game, game.currentPlayerIndex);
    game.currentPlayerIndex = nextIdx;
    await this.saveGameToDatabase(game);
    await this.sendTurnActionButtons(game);
  }

  private async advanceToNextRound(game: Game): Promise<void> {
    // Lưu round hiện tại trước khi chuyển
    const previousRound = game.round;

    // Trong poker thực, bets KHÔNG được reset giữa các vòng
    // Chỉ reset các flags điều khiển vòng cược
    game.hasRaiseInRound = false; // Reset raise flag for new round
    game.lastAggressorIndex = null;

    // Advance round
    switch (game.round) {
      case 'preflop':
        game.round = 'flop';
        // Xóa tin nhắn của vòng preflop trước khi hiển thị flop
        await this.deleteRoundMessages(game.clanId, game.channelId, 'preflop');

        // Burn 1 card, deal 3 flop cards (sau delay)
        await this.delay(this.REVEAL_DELAY_MS);
        game.burned.push(game.deck.pop()!);
        for (let i = 0; i < 3; i++) {
          const card = game.deck.pop();
          if (card) game.board.push(card);
        }
        break;

      case 'flop':
        game.round = 'turn';
        // Xóa tin nhắn của vòng flop trước khi hiển thị turn
        await this.deleteRoundMessages(game.clanId, game.channelId, 'flop');

        // Burn 1 card, deal 1 turn card (sau delay)
        await this.delay(this.REVEAL_DELAY_MS);
        game.burned.push(game.deck.pop()!);
        const turnCard = game.deck.pop();
        if (turnCard) game.board.push(turnCard);
        break;

      case 'turn':
        game.round = 'river';
        // Xóa tin nhắn của vòng turn trước khi hiển thị river
        await this.deleteRoundMessages(game.clanId, game.channelId, 'turn');

        // Burn 1 card, deal 1 river card (sau delay)
        await this.delay(this.REVEAL_DELAY_MS);
        game.burned.push(game.deck.pop()!);
        const riverCard = game.deck.pop();
        if (riverCard) game.board.push(riverCard);
        break;

      case 'river':
        game.round = 'showdown';
        await this.handleShowdown(game);
        return;

      default:
        return;
    }

    // Tìm người chơi đầu tiên sau dealer button
    game.currentPlayerIndex = this.findNextActivePlayer(
      game,
      game.dealerButton,
    );

    // NEW: tất cả active players cần hành động ở round mới
    this.setToActForNewRound(game);

    await this.saveGameToDatabase(game);

    // Gửi thông báo board mới
    if (game.round === 'flop') {
      let dealerLine = '';
      if (game.includeDealer) {
        const dealerCards =
          game.dealer?.hole?.length > 0
            ? game.dealer.hole.join(' ')
            : 'Chưa có bài';
        dealerLine = `🎰 **Bài của Dealer**: ${dealerCards}\n`;
      }
      await this.sendChannelMessage(
        game.clanId,
        game.channelId,
        `🔥 Flop: [ ${game.board[0]} ${game.board[1]} ${game.board[2]} ]
${dealerLine}🂠 Board: [ ${game.board[0]} ${game.board[1]} ${game.board[2]} ]
💰 Pot: ${game.pot} | Mức cược hiện tại: ${game.currentBet}`,
      );
    } else if (game.round === 'turn') {
      let dealerLine = '';
      if (game.includeDealer) {
        const dealerCards =
          game.dealer?.hole?.length > 0
            ? game.dealer.hole.join(' ')
            : 'Chưa có bài';
        dealerLine = `🎰 **Bài của Dealer**: ${dealerCards}\n`;
      }
      await this.sendChannelMessage(
        game.clanId,
        game.channelId,
        `🔥 Turn: [ ${game.board[3]} ]
${dealerLine}🂠 Board: [ ${game.board[0]} ${game.board[1]} ${game.board[2]} ${game.board[3]} ]
💰 Pot: ${game.pot} | Mức cược hiện tại: ${game.currentBet}`,
      );
    } else if (game.round === 'river') {
      let dealerLine = '';
      if (game.includeDealer) {
        const dealerCards =
          game.dealer?.hole?.length > 0
            ? game.dealer.hole.join(' ')
            : 'Chưa có bài';
        dealerLine = `🎰 **Bài của Dealer**: ${dealerCards}\n`;
      }
      await this.sendChannelMessage(
        game.clanId,
        game.channelId,
        `🔥 River: [ ${game.board[4]} ]
${dealerLine}🂠 Board: [ ${game.board.join(' ')} ]
💰 Pot: ${game.pot} | Mức cược hiện tại: ${game.currentBet}`,
      );

      // Dừng game sau khi mở river (5 lá bài)
      await this.endGameAfterRiver(game);
      return;
    }

    // Gửi bài của từng user theo rank khi mở bài
    await this.sendPrivatePlayerCardsByRank(game);

    // Gửi action buttons cho người chơi tiếp theo
    await this.sendTurnActionButtons(game);
  }

  private findNextActivePlayer(game: Game, startIndex: number): number {
    for (let i = 1; i <= game.players.length; i++) {
      const index = (startIndex + i) % game.players.length;
      const player = game.players[index];
      if (!player.hasFolded) {
        return index;
      }
    }
    return startIndex; // Fallback
  }

  // === NEW: điều phối vòng cược theo chuẩn Hold'em ===
  private setToActForNewRound(game: Game) {
    game.toActIds = game.players.filter((p) => !p.hasFolded).map((p) => p.id);
  }

  private setToActAfterRaise(game: Game, raiserId: string) {
    game.toActIds = game.players
      .filter((p) => !p.hasFolded && p.id !== raiserId)
      .map((p) => p.id);
  }

  private removeFromToAct(game: Game, playerId: string) {
    game.toActIds = game.toActIds.filter((id) => id !== playerId);
  }

  private findNextActorIndex(game: Game, startIndex: number): number {
    const n = game.players.length;
    // Ưu tiên người vẫn còn “toAct”
    for (let i = 1; i <= n; i++) {
      const idx = (startIndex + i) % n;
      const p = game.players[idx];
      if (!p.hasFolded && game.toActIds.includes(p.id)) return idx;
    }
    // Fallback: ai còn active
    for (let i = 1; i <= n; i++) {
      const idx = (startIndex + i) % n;
      const p = game.players[idx];
      if (!p.hasFolded) return idx;
    }
    return startIndex;
  }

  private async handleShowdown(game: Game): Promise<void> {
    try {
      // Liệt kê người chơi còn lại (chưa fold)
      const contenders = game.players.filter((p) => !p.hasFolded);
      if (contenders.length === 0) {
        // Không hợp lệ, kết thúc hand
        await this.sendChannelMessage(
          game.clanId,
          game.channelId,
          `🎭 Showdown: không còn ai hợp lệ. Pot hoàn về nhà cái.`,
        );
        await this.resetForNextHand(game);
        return;
      }

      // Sử dụng hệ thống ranking mới
      const ranked = contenders
        .map((p) => {
          const hand = [...p.hole, ...game.board];
          const rank = this.calculateHandRank(hand);
          return {
            player: p,
            rank,
            hand,
          };
        })
        .sort((a, b) => {
          if (a.rank.rank !== b.rank.rank) {
            return b.rank.rank - a.rank.rank; // Rank cao hơn lên trước
          }
          // Nếu cùng rank, so sánh kicker
          for (
            let i = 0;
            i < Math.min(a.rank.kickers.length, b.rank.kickers.length);
            i++
          ) {
            if (a.rank.kickers[i] !== b.rank.kickers[i]) {
              return b.rank.kickers[i] - a.rank.kickers[i];
            }
          }
          return 0;
        });

      // Chỉ lấy 1 người thắng duy nhất (người có bài cao nhất)
      const winner = ranked[0].player;
      const winners = [winner];

      // Hiển thị kết quả showdown với rank
      let showdownMessage = `🎭 **SHOWDOWN** - Kết quả cuối cùng:\n\n`;

      ranked.forEach((item, index) => {
        const { player, rank } = item;
        const rankName = this.getRankName(rank.rank);
        const cards = player.hole.map((card) => `[${card}]`).join(' ');
        const position = index + 1;

        showdownMessage += `${position}. **${player.name}**: ${cards} - *${rankName}*\n`;
      });

      await this.sendChannelMessage(
        game.clanId,
        game.channelId,
        showdownMessage,
      );

      await this.awardPotAndRotate(
        game,
        winners.map((w) => w.id),
      );
    } catch (e) {
      console.error('Showdown error:', e);
      await this.sendChannelMessage(
        game.clanId,
        game.channelId,
        `❌ Lỗi showdown: ${(e as Error).message}`,
      );
      await this.resetForNextHand(game);
    }
  }

  private async delay(ms: number): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  private rankOrder(rank: string): number {
    const order = [
      '2',
      '3',
      '4',
      '5',
      '6',
      '7',
      '8',
      '9',
      '10',
      'J',
      'Q',
      'K',
      'A',
    ];
    return order.indexOf(rank);
  }

  private async awardPotAndRotate(
    game: Game,
    winnerIds: string[],
  ): Promise<void> {
    if (winnerIds.length === 0) {
      console.log('❌ No winners found, resetting hand');
      await this.resetForNextHand(game);
      return;
    }

    // Chỉ có 1 người thắng nên toàn bộ pot cho người đó
    const totalWinnings = game.pot;

    console.log('🏆 Awarding pot to winner:', {
      winnerIds: winnerIds,
      totalWinnings: totalWinnings,
      pot: game.pot,
    });

    // Update chips in game and database cho người thắng duy nhất
    for (const player of game.players) {
      if (winnerIds.includes(player.id)) {
        const oldChips = player.chips;
        player.chips += totalWinnings;

        console.log(`💰 Updated chips for winner ${player.id}:`, {
          playerName: player.name,
          oldChips: oldChips,
          totalWinnings: totalWinnings,
          newChips: player.chips,
        });

        // Add money back to user's database account
        if (player.id !== 'DEALER') {
          await this.addMoneyToUser(player.id, totalWinnings);
          console.log(
            `💳 Added ${totalWinnings.toLocaleString()} to user ${player.id} database`,
          );
        }
        break; // Chỉ có 1 người thắng
      }
    }

    const winner = game.players.find((p) => winnerIds.includes(p.id));
    const winnerName = winner?.name || 'Unknown';

    // Get the winner's hand rank for display
    let winningHand = 'High Card (Mậu thầu)';
    if (winner) {
      const hand = [...winner.hole, ...game.board];
      const rank = this.calculateHandRank(hand);
      winningHand = this.getRankName(rank.rank);
    }

    await this.sendChannelMessage(
      game.clanId,
      game.channelId,
      `🏆 **Người thắng:** ${winnerName} với **${winningHand}**!\n` +
        `💰 Nhận được: **${totalWinnings.toLocaleString()}** 🪙`,
    );

    console.log(
      `🎉 Game completed - ${winnerName} won ${totalWinnings.toLocaleString()} coins`,
    );

    // Xóa tất cả tin nhắn cũ của game để tránh spam
    await this.deleteGameMessages(game.clanId, game.channelId);

    await this.resetForNextHand(game);
  }

  // Add money to user's database account
  private async addMoneyToUser(
    playerId: string,
    amount: number,
  ): Promise<void> {
    try {
      const user = await this.userRepository.findOne({
        where: { user_id: playerId },
      });

      if (user) {
        const oldAmount = user.amount;
        user.amount += amount;
        await this.userRepository.save(user);

        console.log(`💳 Successfully added money to user ${playerId}:`, {
          oldAmount: oldAmount,
          addedAmount: amount,
          newAmount: user.amount,
        });
      } else {
        console.log(
          `❌ User ${playerId} not found in database for money addition`,
        );
      }
    } catch (error) {
      console.error('Error adding money to user:', error);
    }
  }

  private async resetForNextHand(game: Game): Promise<void> {
    // Xóa tin nhắn cũ trước khi reset cho hand mới
    await this.deleteGameMessages(game.clanId, game.channelId);

    // Xoay button tới người còn chip tiếp theo
    const totalPlayers = game.players.length;
    let nextButton = (game.dealerButton + 1) % totalPlayers;
    let loopCount = 0;
    while (game.players[nextButton].chips <= 0 && loopCount < totalPlayers) {
      nextButton = (nextButton + 1) % totalPlayers;
      loopCount++;
    }
    game.dealerButton = nextButton;

    // Kiểm tra còn đủ người (>= 2 người có chip)
    const canPlay = game.players.filter((p) => p.chips > 0);
    if (canPlay.length < 2) {
      await this.sendChannelMessage(
        game.clanId,
        game.channelId,
        '🏁 Bàn kết thúc vì không đủ người còn chip.',
      );
      // Kết thúc game
      game.isActive = false;
      await this.saveGameToDatabase(game);
      return;
    }

    // Reset state
    game.board = [];
    game.burned = [];
    game.pot = 0;
    game.currentBet = 0;
    game.round = 'waiting';
    for (const p of game.players) {
      p.hole = [];
      p.hasFolded = false;
      p.currentBet = 0;
    }

    // Tạo bộ bài mới
    game.deck = this.createDeck();
    this.shuffleDeck(game.deck);

    await this.saveGameToDatabase(game);

    // Kết thúc game sau khi có kết quả showdown
    game.isActive = false;
    await this.saveGameToDatabase(game);

    // Xóa game khỏi activeGames và cleanup timeout
    const gameKey = `${game.clanId}_${game.channelId}`;
    this.activeGames.delete(gameKey);

    // Xóa tất cả timeout liên quan
    this.clearTurnTimeout(gameKey);
    for (const player of game.players) {
      const timeoutKey = `insufficient_${gameKey}_${player.id}`;
      const insufficientTimeout =
        this.insufficientFundsTimeouts.get(timeoutKey);
      if (insufficientTimeout) {
        clearTimeout(insufficientTimeout);
        this.insufficientFundsTimeouts.delete(timeoutKey);
      }
    }

    await this.sendChannelMessage(
      game.clanId,
      game.channelId,
      `🏁 **Game kết thúc!** Cảm ơn các bạn đã tham gia!`,
    );
  }

  // Debug function để kiểm tra tracked messages
  async debugTrackedMessages(
    clanId: string,
    channelId: string,
  ): Promise<GameResult> {
    const gameKey = `${clanId}_${channelId}`;
    const messageIds = this.gameMessageIds.get(gameKey) || [];
    const roundMessages = this.roundMessageIds.get(gameKey) || {};
    const game = this.activeGames.get(gameKey);

    const debugInfo = {
      gameKey,
      currentRound: game?.round || 'unknown',
      totalTrackedMessages: messageIds.length,
      messagesByRound: roundMessages,
      maxBeforeCleanup: this.MAX_MESSAGES_BEFORE_CLEANUP,
    };

    console.log('🔍 Debug tracked messages:', debugInfo);

    let debugText = `🔍 **Debug Info**\n📊 Total messages: ${messageIds.length}\n🎲 Current round: ${game?.round || 'unknown'}\n⚙️ Max before cleanup: ${this.MAX_MESSAGES_BEFORE_CLEANUP}\n\n📋 **Messages by round:**\n`;

    for (const [round, ids] of Object.entries(roundMessages)) {
      debugText += `- ${round}: ${ids.length} messages\n`;
    }

    await this.sendChannelMessage(clanId, channelId, debugText);

    return {
      success: true,
      message: `Tracking ${messageIds.length} messages across ${Object.keys(roundMessages).length} rounds`,
    };
  }

  async endGame(
    clanId: string,
    channelId: string,
    playerId: string,
  ): Promise<GameResult> {
    const gameKey = `${clanId}_${channelId}`;
    const game = this.activeGames.get(gameKey);

    if (!game) {
      return { success: false, message: 'Không có game nào đang chạy' };
    }

    // Chỉ creator mới có thể end game
    if (game.players[0].id !== playerId) {
      return {
        success: false,
        message: 'Chỉ người tạo game mới có thể kết thúc',
      };
    }

    // Xóa timeout nếu có
    const timeout = this.gameTimeouts.get(gameKey);
    if (timeout) {
      clearTimeout(timeout);
      this.gameTimeouts.delete(gameKey);
    }

    // Xóa turn timeout nếu có
    this.clearTurnTimeout(gameKey);

    // Xóa turn message ID
    this.turnMessageIds.delete(gameKey);

    // Xóa tất cả insufficient funds timeout
    for (const player of game.players) {
      const timeoutKey = `insufficient_${gameKey}_${player.id}`;
      const insufficientTimeout =
        this.insufficientFundsTimeouts.get(timeoutKey);
      if (insufficientTimeout) {
        clearTimeout(insufficientTimeout);
        this.insufficientFundsTimeouts.delete(timeoutKey);
      }
    }

    // Xóa game khỏi memory
    this.activeGames.delete(gameKey);

    await this.pokerGameRepository.update(
      { clanId, channelId, isActive: true },
      { isActive: false },
    );

    // Xóa tất cả tin nhắn cũ của game để tránh spam
    await this.deleteGameMessages(clanId, channelId);

    return { success: true, message: 'Game đã được kết thúc' };
  }

  async sendChannelMessage(
    clanId: string,
    channelId: string,
    content: string,
    components?: any[],
  ): Promise<string | null> {
    try {
      const client = this.mezonClientService.getClient();
      const clan = client.clans.get(clanId);
      const channel = await clan?.channels.fetch(channelId);

      if (channel) {
        const messagePayload: any = { t: content };
        if (components) {
          messagePayload.components = components;
        }

        const message = await (channel as any).send(messagePayload);

        // Lưu message ID để có thể xóa sau
        if (message?.id) {
          this.trackMessageForGame(clanId, channelId, message.id, !!components);
        }

        return message?.id || null;
      } else {
        console.log('❌ Channel not found:', { clanId, channelId });
      }
    } catch (error) {
      console.error('❌ Lỗi gửi tin nhắn channel:', error);
    }
    return null;
  }

  // Track tin nhắn theo game và vòng
  private trackMessageForGame(
    clanId: string,
    channelId: string,
    messageId: string,
    hasComponents: boolean,
  ): void {
    const gameKey = `${clanId}_${channelId}`;
    const game = this.activeGames.get(gameKey);
    const currentRound = game?.round || 'unknown';

    // Track theo game
    const currentMessages = this.gameMessageIds.get(gameKey) || [];
    currentMessages.push(messageId);
    this.gameMessageIds.set(gameKey, currentMessages);

    // Track theo vòng
    const roundMessages = this.roundMessageIds.get(gameKey) || {};
    if (!roundMessages[currentRound]) {
      roundMessages[currentRound] = [];
    }
    roundMessages[currentRound].push(messageId);
    this.roundMessageIds.set(gameKey, roundMessages);

    // Auto-cleanup theo game (giữ logic cũ)
    if (currentMessages.length > this.MAX_MESSAGES_BEFORE_CLEANUP) {
      const messagesToDelete = currentMessages.slice(0, -3);
      const messagesToKeep = currentMessages.slice(-3);

      this.gameMessageIds.set(gameKey, messagesToKeep);

      setTimeout(() => {
        this.deleteSpecificMessages(clanId, channelId, messagesToDelete);
      }, 1000);
    }
  }

  // Xóa tin nhắn của vòng cụ thể
  async deleteRoundMessages(
    clanId: string,
    channelId: string,
    round: string,
  ): Promise<void> {
    const gameKey = `${clanId}_${channelId}`;
    const roundMessages = this.roundMessageIds.get(gameKey);

    if (!roundMessages || !roundMessages[round]) {
      console.log(`📭 No messages found for round ${round}`);
      return;
    }

    const messageIds = roundMessages[round];

    // Xóa tin nhắn
    await this.deleteSpecificMessages(clanId, channelId, messageIds);

    // Xóa khỏi tracking
    delete roundMessages[round];
    this.roundMessageIds.set(gameKey, roundMessages);

    // Xóa khỏi game messages
    const gameMessages = this.gameMessageIds.get(gameKey) || [];
    const filteredGameMessages = gameMessages.filter(
      (id) => !messageIds.includes(id),
    );
    this.gameMessageIds.set(gameKey, filteredGameMessages);
  }

  // Xóa hết tất cả tin nhắn trước khi đến lượt người khác
  async cleanupMessagesForNewTurn(
    clanId: string,
    channelId: string,
  ): Promise<void> {
    const gameKey = `${clanId}_${channelId}`;
    const allMessages = this.gameMessageIds.get(gameKey) || [];

    if (allMessages.length === 0) {
      console.log(`📭 No messages tracked, skipping cleanup`);
      return;
    }

    // Xóa TẤT CẢ tin nhắn trước đó
    await this.deleteSpecificMessages(clanId, channelId, allMessages);

    // Reset tracking - xóa hết tất cả
    this.gameMessageIds.delete(gameKey);
    this.roundMessageIds.delete(gameKey);
  }

  async deleteSpecificMessages(
    clanId: string,
    channelId: string,
    messageIds: string[],
  ): Promise<void> {
    if (messageIds.length === 0) return;

    const client = this.mezonClientService.getClient();
    let deletedCount = 0;
    let errorCount = 0;

    try {
      const clan = client.clans.get(clanId);
      const channel = await clan?.channels.fetch(channelId);

      if (!channel) {
        console.log('❌ Channel not found for deletion');
        return;
      }

      for (const messageId of messageIds) {
        try {
          const message = await (channel as any).messages.fetch(messageId);
          if (message) {
            await message.delete();
            deletedCount++;
          }

          // Delay ngắn để tránh rate limit
          await new Promise((resolve) => setTimeout(resolve, 50));
        } catch (error) {
          errorCount++;
        }
      }
    } catch (error) {
      console.error('❌ Error in deleteSpecificMessages:', error);
    }
  }

  async deleteGameMessages(clanId: string, channelId: string): Promise<void> {
    try {
      const gameKey = `${clanId}_${channelId}`;
      const messageIds = this.gameMessageIds.get(gameKey) || [];

      if (messageIds.length === 0) return;

      await this.deleteSpecificMessages(clanId, channelId, messageIds);

      // Xóa danh sách message IDs và round message IDs
      this.gameMessageIds.delete(gameKey);
      this.roundMessageIds.delete(gameKey);
    } catch (error) {
      console.error('❌ Error in deleteGameMessages:', error);
    }
  }

  async editChannelMessage(
    clanId: string,
    channelId: string,
    messageId: string,
    content: string,
    components?: any[],
  ): Promise<void> {
    try {
      const client = this.mezonClientService.getClient();
      const clan = client.clans.get(clanId);
      const channel = await clan?.channels.fetch(channelId);
      const messagesChannel = await channel?.messages.fetch(messageId);

      if (channel) {
        const messagePayload: any = {
          t: content,
          mk: [{ type: EMarkdownType.PRE, s: 0, e: content.length }],
        };
        if (components) {
          messagePayload.components = components;
        }

        await messagesChannel?.reply(messagePayload);
      } else {
        console.log('❌ Channel not found for edit:', { clanId, channelId });
      }
    } catch (error) {
      console.error('❌ Lỗi edit tin nhắn channel:', error);
    }
  }

  async sendPrivateMessage(
    userId: string,
    content: string,
    clanId?: string,
    channelId?: string,
  ): Promise<void> {
    try {
      if (clanId && channelId) {
        const client = this.mezonClientService.getClient();
        const clan = client.clans.get(clanId);
        const channel = await clan?.channels.fetch(channelId);

        if (channel) {
          await channel.sendEphemeral(userId, {
            t: content,
          });
        }
      } else {
        console.log(
          `Ephemeral fallback (missing clan/channel) to ${userId}: ${content}`,
        );
      }
    } catch (error) {
      console.error('Error sending private message:', error);
      throw error;
    }
  }

  async sendTurnActionButtons(game: Game): Promise<void> {
    const currentPlayer = game.players[game.currentPlayerIndex];
    if (!currentPlayer || currentPlayer.hasFolded) {
      return;
    }

    try {
      // Xóa timeout cũ nếu có
      const gameKey = `${game.clanId}_${game.channelId}`;
      const oldTimeout = this.turnTimeouts.get(gameKey);
      if (oldTimeout) {
        clearTimeout(oldTimeout);
      }

      // Xóa insufficient funds timeout nếu người chơi hiện tại có đủ tiền
      if (currentPlayer.id !== 'DEALER') {
        const user = await this.userRepository.findOne({
          where: { user_id: currentPlayer.id },
        });
        const userAmount = user?.amount || 0;
        const callAmount = Math.max(
          0,
          game.currentBet - currentPlayer.currentBet,
        );

        if (userAmount >= callAmount) {
          const timeoutKey = `insufficient_${gameKey}_${currentPlayer.id}`;
          const insufficientTimeout =
            this.insufficientFundsTimeouts.get(timeoutKey);
          if (insufficientTimeout) {
            clearTimeout(insufficientTimeout);
            this.insufficientFundsTimeouts.delete(timeoutKey);
          }
        }
      }

      // Tạo action buttons - chỉ hiển thị buttons có thể sử dụng
      const canCheck = currentPlayer.currentBet >= game.currentBet;
      const callAmount = Math.max(
        0,
        game.currentBet - currentPlayer.currentBet,
      );

      console.log('🎯 Button logic:', {
        playerName: currentPlayer.name,
        playerCurrentBet: currentPlayer.currentBet,
        gameCurrentBet: game.currentBet,
        canCheck,
        callAmount,
        playerChips: currentPlayer.chips,
        betAmount: game.betAmount,
      });

      const buttons: any[] = [];
      console.log('🎯 Starting button creation...');

      // 1. CHECK BUTTON - hiển thị khi có thể check (không cần call thêm)
      if (canCheck) {
        console.log('🎯 Adding Check button');
        buttons.push({
          id: `poker_check_${game.id}_${game.clanId}_${game.channelId}`,
          type: EMessageComponentType.BUTTON as any,
          component: {
            label: '👁️ Check',
            style: EButtonMessageStyle.SECONDARY as any,
          },
        });
      }

      // 1.1. CALL BUTTON - hiển thị khi cần call (thay thế Check nếu không thể check)
      // Hiển thị luôn nếu có callAmount > 0, không cần kiểm tra chips
      if (!canCheck && callAmount > 0) {
        console.log('🎯 Adding Call button instead of Check:', {
          callAmount,
          playerChips: currentPlayer.chips,
        });
        buttons.push({
          id: `poker_call_${game.id}_${game.clanId}_${game.channelId}`,
          type: EMessageComponentType.BUTTON as any,
          component: {
            label: `💰 Call (${callAmount})`,
            style: EButtonMessageStyle.PRIMARY as any,
          },
        });
      }

      // 2. RAISE BUTTON - luôn hiển thị nếu người chơi có đủ tiền để raise
      const raiseAmount = game.betAmount; // Raise thêm số tiền bằng bet amount ban đầu
      const totalAfterRaise = game.currentBet + raiseAmount;
      const playerNeedsToRaise = totalAfterRaise - currentPlayer.currentBet;

      console.log('🎯 Raise button logic:', {
        round: game.round,
        raiseAmount,
        currentBet: game.currentBet,
        totalAfterRaise,
        playerCurrentBet: currentPlayer.currentBet,
        playerNeedsToRaise,
        playerChips: currentPlayer.chips,
        canRaise:
          playerNeedsToRaise > 0 && currentPlayer.chips >= playerNeedsToRaise,
      });

      // Hiển thị raise button luôn nếu có thể raise (không cần kiểm tra chips)
      if (playerNeedsToRaise > 0) {
        console.log('🎯 Adding Raise button');
        buttons.push({
          id: `poker_raise_${game.id}_${game.clanId}_${game.channelId}`,
          type: EMessageComponentType.BUTTON as any,
          component: {
            label: `📈 Raise (+${raiseAmount})`,
            style: EButtonMessageStyle.SUCCESS as any,
          },
        });
      } else {
        console.log('🎯 Raise button NOT added:', {
          playerChips: currentPlayer.chips,
          playerNeedsToRaise,
          reason: 'Already at max bet or higher',
        });
      }

      // 3. ALL-IN BUTTON - hiển thị nếu user có amount >= 1 trong database
      if (currentPlayer.id !== 'DEALER') {
        try {
          const user = await this.userRepository.findOne({
            where: { user_id: currentPlayer.id },
          });

          const userAmount = user?.amount || 0;

          if (userAmount >= 1) {
            console.log(
              '🎯 Adding All-in button with user amount:',
              userAmount,
            );
            buttons.push({
              id: `poker_allin_${game.id}_${game.clanId}_${game.channelId}`,
              type: EMessageComponentType.BUTTON as any,
              component: {
                label: `🔥 All-in (${userAmount.toLocaleString()})`,
                style: EButtonMessageStyle.DANGER as any,
              },
            });
          } else {
            console.log(
              '🎯 All-in button NOT added - user amount < 1:',
              userAmount,
            );
          }
        } catch (error) {
          console.error('Error fetching user amount for All-in button:', error);
        }
      }

      // 4. FOLD BUTTON - luôn hiển thị
      console.log('🎯 Adding Fold button');
      buttons.push({
        id: `poker_fold_${game.id}_${game.clanId}_${game.channelId}`,
        type: EMessageComponentType.BUTTON as any,
        component: {
          label: '📄 Fold',
          style: EButtonMessageStyle.SECONDARY as any,
        },
      });

      console.log(
        '🎯 Final buttons array:',
        buttons.length,
        buttons.map((b) => b.component.label),
      );

      const components = [
        {
          components: buttons,
        },
      ];

      console.log(
        '🎯 Components to send:',
        JSON.stringify(components, null, 2),
      );

      const playerMentions = game.players
        .map((p) => `${p.name} (<@${p.id}>)`)
        .join(' ');
      // Hiển thị bài của dealer (chỉ khi có dealer)
      let dealerLine = '';
      if (game.includeDealer) {
        const dealerCards =
          game.dealer?.hole?.length > 0
            ? game.dealer.hole.join(' ')
            : 'Chưa có bài';
        dealerLine = `🎰 **Bài của Dealer**: ${dealerCards}\n`;
      }

      // Hiển thị Board với format đẹp hơn
      let boardDisplay = '';
      if (game.board.length === 0 || game.round === 'preflop') {
        boardDisplay = '🂠 Board: [ ___ ___ ___ ] (Chưa mở bài)';
      } else if (game.round === 'flop') {
        boardDisplay = `🂠 Board: [ ${game.board[0]} ${game.board[1]} ${game.board[2]} ]`;
      } else if (game.round === 'turn') {
        boardDisplay = `🂠 Board: [ ${game.board[0]} ${game.board[1]} ${game.board[2]} ${game.board[3]} ]`;
      } else if (game.round === 'river') {
        boardDisplay = `🂠 Board: [ ${game.board.join(' ')} ]`;
      }

      const messageContent = `🎲 Hand mới — Button: ${game.players[game.dealerButton]?.name} | SB: ${game.players[game.dealerButton]?.name} | BB: ${game.players[(game.dealerButton + 1) % game.players.length]?.name}
💰 Pot: ${game.pot} | Mức cược hiện tại: ${game.currentBet}

${dealerLine}${boardDisplay}

👉 ${currentPlayer.name} tới lượt — hành động: check/call/raise/fold | ⏰ 30s ⚠️ **Auto FOLD nếu không click button!**
${playerMentions}`;

      const existingMessageId = this.turnMessageIds.get(gameKey);
      if (existingMessageId) {
        await this.editChannelMessage(
          game.clanId,
          game.channelId,
          existingMessageId,
          messageContent,
          components,
        );
      } else {
        const messageId = await this.sendChannelMessage(
          game.clanId,
          game.channelId,
          messageContent,
          components,
        );
        console.log('🎯 Message sent with ID:', messageId);
        if (messageId) {
          this.turnMessageIds.set(gameKey, messageId);
        }
      }

      // Set timeout cho lượt này (30 giây)
      const turnTimeout = setTimeout(async () => {
        await this.handleTurnTimeout(game, currentPlayer.id);
      }, this.TURN_TIMEOUT);

      this.turnTimeouts.set(gameKey, turnTimeout);
    } catch (error) {
      console.error('Error sending turn action buttons:', error);
    }
  }

  private async handleTurnTimeout(game: Game, playerId: string): Promise<void> {
    try {
      const gameKey = `${game.clanId}_${game.channelId}`;

      // Theo yêu cầu: LUÔN LUÔN FOLD khi hết thời gian (30s) không click button
      const player = game.players[game.currentPlayerIndex];

      // Kiểm tra xem có đúng player và đúng lượt không
      if (player && player.id === playerId && !player.hasFolded) {
        // Luôn fold khi timeout, không check
        await this.makeFold(game.clanId, game.channelId, playerId);

        // Gửi thông báo timeout
        await this.sendChannelMessage(
          game.clanId,
          game.channelId,
          `⏰ <@${playerId}> đã hết thời gian (30s) không có tương tác — **AUTO FOLD**!`,
        );
      }

      // Clear timeout
      this.turnTimeouts.delete(gameKey);
    } catch (error) {
      console.error('Error handling turn timeout:', error);
    }
  }

  private clearTurnTimeout(gameKey: string): void {
    const timeout = this.turnTimeouts.get(gameKey);
    if (timeout) {
      clearTimeout(timeout);
      this.turnTimeouts.delete(gameKey);
    }
    // Xóa turn message ID khi clear timeout
    this.turnMessageIds.delete(gameKey);
  }

  private async dealCardsAndStartGame(gameKey: string): Promise<void> {
    console.log('🎰 dealCardsAndStartGame called for gameKey:', gameKey);
    const game = this.activeGames.get(gameKey);
    if (!game) {
      console.log('❌ No game found for gameKey:', gameKey);
      console.log('📋 Available games:', Array.from(this.activeGames.keys()));
      return;
    }

    // Xóa tin nhắn cũ khi bắt đầu game mới
    await this.deleteGameMessages(game.clanId, game.channelId);

    console.log('✅ Found game for dealing cards:', {
      gameId: game.id,
      isActive: game.isActive,
      playersCount: game.players.length,
    });

    try {
      // Phát bài cho players và dealer
      for (let i = 0; i < 2; i++) {
        for (const player of game.players) {
          const card = game.deck.pop();
          if (card) player.hole.push(card);
        }
        // Chỉ chia bài cho dealer nếu game có dealer
        if (game.includeDealer) {
          const dealerCard = game.deck.pop();
          if (dealerCard) game.dealer.hole.push(dealerCard);
        }
      }

      // Gửi bài cho từng người chơi bằng sendEphemeral
      for (const player of game.players) {
        if (player.id !== 'DEALER') {
          try {
            await this.sendPrivateMessage(
              player.id,
              `🎲 **Bài của bạn**: ${player.hole.join(' ')}`,
              game.clanId,
              game.channelId,
            );
          } catch (dmError) {
            console.error(`Không thể gửi bài cho ${player.id}:`, dmError);
          }
        }
      }

      // Hiển thị bài của dealer trong channel và pot ban đầu (chỉ khi có dealer)
      if (game.includeDealer) {
        await this.sendChannelMessage(
          game.clanId,
          game.channelId,
          `🎰 **Bài của Dealer**: ${game.dealer.hole.join(' ')}
🂠 Board: [ ___ ___ ___ ] (Chưa mở bài)
💰 **Pot ban đầu**: ${game.pot.toLocaleString()} 🪙 (${game.players.filter((p) => p.id !== 'DEALER').length} người × ${game.betAmount.toLocaleString()})`,
        );
      } else {
        await this.sendChannelMessage(
          game.clanId,
          game.channelId,
          `🎮 **Game Poker (No Dealer)** đã bắt đầu!
🂠 Board: [ ___ ___ ___ ] (Chưa mở bài)
💰 **Pot ban đầu**: ${game.pot.toLocaleString()} 🪙 (${game.players.length} người × ${game.betAmount.toLocaleString()})`,
        );
      }

      // Chuyển sang preflop và đặt blinds
      game.round = 'preflop';
      this.postBlinds(game);

      // Tạo turn message với buttons
      await this.sendTurnActionButtons(game);

      // Lưu game state
      await this.saveGameToDatabase(game);

      // Xóa timeout
      const timeout = this.gameTimeouts.get(gameKey);
      if (timeout) {
        clearTimeout(timeout);
        this.gameTimeouts.delete(gameKey);
      }

      // Action buttons đã được gửi ở trên

      console.log(`Game ${game.id} đã phát bài và bắt đầu`);
    } catch (error) {
      console.error('Error dealing cards:', error);
    }
  }

  private createDeck(): string[] {
    const deck: string[] = [];
    for (const suit of this.SUITS) {
      for (const rank of this.RANKS) {
        deck.push(`${rank}${suit}`);
      }
    }
    return deck;
  }

  private shuffleDeck(deck: string[]): void {
    for (let i = deck.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [deck[i], deck[j]] = [deck[j], deck[i]];
    }
  }

  private postBlinds(game: Game): void {
    // Vòng đầu tiên không có blinds - tất cả người chơi đều bắt đầu với bet = 0
    for (const player of game.players) {
      player.currentBet = 0;
    }

    game.currentBet = 0;

    game.currentPlayerIndex = (game.dealerButton + 1) % game.players.length;

    this.setToActForNewRound(game);
    game.lastAggressorIndex = null;
  }

  private async saveGameToDatabase(game: Game): Promise<void> {
    try {
      const existingGame = await this.pokerGameRepository.findOne({
        where: {
          clanId: game.clanId,
          channelId: game.channelId,
          isActive: true,
        },
      });

      if (existingGame) {
        await this.pokerGameRepository.update(existingGame.id, {
          gameState: game as any,
          updatedAt: new Date(),
        });
      } else {
        const pokerGame = new PokerGame();
        pokerGame.clanId = game.clanId;
        pokerGame.channelId = game.channelId;
        pokerGame.creatorId = game.players[0].id;
        pokerGame.gameState = game as any;
        pokerGame.isActive = true;

        await this.pokerGameRepository.save(pokerGame);
      }
    } catch (error) {
      console.error('Error saving game to database:', error);
    }
  }
  private async sendPrivatePlayerCardsByRank(game: Game): Promise<void> {
    try {
      // Lấy danh sách người chơi còn lại (chưa fold)
      const activePlayers = game.players.filter((p) => !p.hasFolded);
      if (activePlayers.length === 0) return;

      for (const player of activePlayers) {
        if (player.id === 'DEALER') continue;

        try {
          const hand = [...player.hole, ...game.board];
          const rank = this.calculateHandRank(hand);
          const rankName = this.getRankName(rank.rank);
          const cards = player.hole.map((card) => `[${card}]`).join(' ');

          const privateMessage =
            `🃏 **Đánh giá bài của bạn:**\n\n` +
            `Bài của bạn: ${cards}\n` +
            `Xếp hạng: *${rankName}*`;

          await this.sendPrivateMessage(
            player.id,
            privateMessage,
            game.clanId,
            game.channelId,
          );
        } catch (dmError) {
          console.error(`Không thể gửi bài cho ${player.id}:`, dmError);
        }
      }
    } catch (error) {
      console.error('Error sending player cards by rank:', error);
    }
  }

  private async sendPlayerCardsByRank(game: Game): Promise<void> {
    try {
      // Lấy danh sách người chơi còn lại (chưa fold)
      const activePlayers = game.players.filter((p) => !p.hasFolded);

      if (activePlayers.length === 0) return;

      // Tính rank cho từng người chơi
      const playerRanks = activePlayers.map((player) => {
        const hand = [...player.hole, ...game.board];
        const rank = this.calculateHandRank(hand);
        return {
          player,
          rank,
          hand,
        };
      });

      // Sắp xếp theo rank (từ cao xuống thấp)
      playerRanks.sort((a, b) => {
        if (a.rank.rank !== b.rank.rank) {
          return b.rank.rank - a.rank.rank; // Rank cao hơn lên trước
        }
        // Nếu cùng rank, so sánh kicker
        for (
          let i = 0;
          i < Math.min(a.rank.kickers.length, b.rank.kickers.length);
          i++
        ) {
          if (a.rank.kickers[i] !== b.rank.kickers[i]) {
            return b.rank.kickers[i] - a.rank.kickers[i];
          }
        }
        return 0;
      });

      // Tạo message hiển thị bài theo rank
      let message = `🃏 **Bảng xếp hạng bài hiện tại:**\n\n`;

      playerRanks.forEach((item, index) => {
        const { player, rank } = item;
        const rankName = this.getRankName(rank.rank);
        const cards = player.hole.map((card) => `[${card}]`).join(' ');

        message += `${index + 1}. **${player.name}**: ${cards} - *${rankName}*\n`;
      });

      await this.sendChannelMessage(game.clanId, game.channelId, message);
    } catch (error) {
      console.error('Error sending player cards by rank:', error);
    }
  }

  private calculateHandRank(hand: string[]): {
    rank: number;
    kickers: number[];
  } {
    // Lấy 5 lá bài tốt nhất từ 7 lá (2 hole cards + 5 board cards)
    const bestHand = this.getBestFiveCardHand(hand);

    const values = bestHand.map((card) => this.getCardValue(card));
    const suits = bestHand.map((card) => this.getCardSuit(card));

    // Sắp xếp values từ cao xuống thấp
    values.sort((a, b) => b - a);

    // Đếm số lượng của mỗi giá trị
    const counts: { [key: number]: number } = {};
    values.forEach((value) => {
      counts[value] = (counts[value] || 0) + 1;
    });

    const pairs = Object.entries(counts).filter(([_, count]) => count === 2);
    const threes = Object.entries(counts).filter(([_, count]) => count === 3);
    const fours = Object.entries(counts).filter(([_, count]) => count === 4);

    // Kiểm tra flush (5 lá cùng chất)
    const isFlush = this.isFlush(suits);

    // Kiểm tra straight (5 lá liên tiếp)
    const straightInfo = this.isStraight(values);
    const isStraight = straightInfo.isStraight;

    // 1. Royal Flush (10-J-Q-K-A cùng chất)
    if (isFlush && isStraight && values[0] === 14 && values[1] === 13) {
      return { rank: 10, kickers: [14] }; // Royal Flush
    }

    // 2. Straight Flush (5 lá liên tiếp cùng chất)
    if (isFlush && isStraight) {
      return { rank: 9, kickers: [straightInfo.highCard] }; // Straight Flush
    }

    // 3. Four of a Kind (Tứ quý)
    if (fours.length > 0) {
      const fourValue = parseInt(fours[0][0]);
      const kicker = values.find((v) => v !== fourValue) || 0;
      return { rank: 8, kickers: [fourValue, kicker] }; // Four of a kind
    }

    // 4. Full House (Cù lũ)
    if (threes.length > 0 && pairs.length > 0) {
      return {
        rank: 7,
        kickers: [parseInt(threes[0][0]), parseInt(pairs[0][0])],
      }; // Full house
    }

    // 5. Flush (Thùng)
    if (isFlush) {
      return { rank: 6, kickers: values }; // Flush
    }

    // 6. Straight (Sảnh)
    if (isStraight) {
      return { rank: 5, kickers: [straightInfo.highCard] }; // Straight
    }

    // 7. Three of a Kind (Bộ ba)
    if (threes.length > 0) {
      const threeValue = parseInt(threes[0][0]);
      const kickers = values.filter((v) => v !== threeValue).slice(0, 2);
      return { rank: 4, kickers: [threeValue, ...kickers] }; // Three of a kind
    }

    // 8. Two Pair (Hai đôi)
    if (pairs.length >= 2) {
      const pairValues = pairs
        .map(([value, _]) => parseInt(value))
        .sort((a, b) => b - a);
      const kicker = values.find((v) => !pairValues.includes(v)) || 0;
      return { rank: 3, kickers: [...pairValues, kicker] }; // Two pair
    }

    // 9. One Pair (Một đôi)
    if (pairs.length === 1) {
      const pairValue = parseInt(pairs[0][0]);
      const kickers = values.filter((v) => v !== pairValue).slice(0, 3);
      return { rank: 2, kickers: [pairValue, ...kickers] }; // One pair
    }

    // 10. High Card (Mậu thầu)
    return { rank: 1, kickers: values }; // High card
  }

  private getBestFiveCardHand(hand: string[]): string[] {
    // Nếu đúng 5 lá thì trả về luôn
    if (hand.length === 5) {
      return hand;
    }

    // Nếu có 7 lá, tìm combo 5 lá tốt nhất
    if (hand.length === 7) {
      let bestHand = hand.slice(0, 5);
      let bestRank = this.evaluateBasicHand(bestHand);

      // Thử tất cả combo 5 lá từ 7 lá
      for (let i = 0; i < hand.length - 4; i++) {
        for (let j = i + 1; j < hand.length - 3; j++) {
          for (let k = j + 1; k < hand.length - 2; k++) {
            for (let l = k + 1; l < hand.length - 1; l++) {
              for (let m = l + 1; m < hand.length; m++) {
                const combo = [hand[i], hand[j], hand[k], hand[l], hand[m]];
                const rank = this.evaluateBasicHand(combo);

                if (this.compareHands(rank, bestRank) > 0) {
                  bestHand = combo;
                  bestRank = rank;
                }
              }
            }
          }
        }
      }

      return bestHand;
    }

    // Fallback cho các trường hợp khác
    return hand.slice(0, 5);
  }

  private evaluateBasicHand(hand: string[]): {
    rank: number;
    kickers: number[];
  } {
    const values = hand.map((card) => this.getCardValue(card));
    const suits = hand.map((card) => this.getCardSuit(card));
    values.sort((a, b) => b - a);

    const counts: { [key: number]: number } = {};
    values.forEach((value) => {
      counts[value] = (counts[value] || 0) + 1;
    });

    const pairs = Object.entries(counts).filter(([_, count]) => count === 2);
    const threes = Object.entries(counts).filter(([_, count]) => count === 3);
    const fours = Object.entries(counts).filter(([_, count]) => count === 4);

    const isFlush = this.isFlush(suits);
    const straightInfo = this.isStraight(values);
    const isStraight = straightInfo.isStraight;

    if (isFlush && isStraight && values[0] === 14 && values[1] === 13) {
      return { rank: 10, kickers: [14] };
    }
    if (isFlush && isStraight) {
      return { rank: 9, kickers: [straightInfo.highCard] };
    }
    if (fours.length > 0) {
      return { rank: 8, kickers: [parseInt(fours[0][0])] };
    }
    if (threes.length > 0 && pairs.length > 0) {
      return {
        rank: 7,
        kickers: [parseInt(threes[0][0]), parseInt(pairs[0][0])],
      };
    }
    if (isFlush) {
      return { rank: 6, kickers: values };
    }
    if (isStraight) {
      return { rank: 5, kickers: [straightInfo.highCard] };
    }
    if (threes.length > 0) {
      return { rank: 4, kickers: [parseInt(threes[0][0])] };
    }
    if (pairs.length >= 2) {
      const pairValues = pairs
        .map(([value, _]) => parseInt(value))
        .sort((a, b) => b - a);
      return { rank: 3, kickers: pairValues };
    }
    if (pairs.length === 1) {
      return { rank: 2, kickers: [parseInt(pairs[0][0])] };
    }
    return { rank: 1, kickers: values };
  }

  private compareHands(
    hand1: { rank: number; kickers: number[] },
    hand2: { rank: number; kickers: number[] },
  ): number {
    if (hand1.rank !== hand2.rank) {
      return hand1.rank - hand2.rank;
    }

    for (
      let i = 0;
      i < Math.min(hand1.kickers.length, hand2.kickers.length);
      i++
    ) {
      if (hand1.kickers[i] !== hand2.kickers[i]) {
        return hand1.kickers[i] - hand2.kickers[i];
      }
    }

    return 0;
  }

  private getCardValue(card: string): number {
    const value = card.slice(0, -1);
    switch (value) {
      case 'A':
        return 14;
      case 'K':
        return 13;
      case 'Q':
        return 12;
      case 'J':
        return 11;
      case '10': // deck hiện tại tạo '10'
      case 'T': // phòng trường hợp đổi ký hiệu
        return 10;
      default:
        return parseInt(value);
    }
  }

  private getCardSuit(card: string): string {
    return card.slice(-1);
  }

  private isFlush(suits: string[]): boolean {
    return new Set(suits).size === 1;
  }

  private isStraight(values: number[]): {
    isStraight: boolean;
    highCard: number;
  } {
    const uniqueValues = [...new Set(values)].sort((a, b) => b - a);

    if (uniqueValues.length !== 5) {
      return { isStraight: false, highCard: 0 };
    }

    // Kiểm tra straight thông thường
    let isStraight = true;
    for (let i = 0; i < 4; i++) {
      if (uniqueValues[i] - uniqueValues[i + 1] !== 1) {
        isStraight = false;
        break;
      }
    }

    if (isStraight) {
      return { isStraight: true, highCard: uniqueValues[0] };
    }

    // Kiểm tra straight A-2-3-4-5 (wheel)
    if (
      uniqueValues[0] === 14 &&
      uniqueValues[1] === 5 &&
      uniqueValues[2] === 4 &&
      uniqueValues[3] === 3 &&
      uniqueValues[4] === 2
    ) {
      return { isStraight: true, highCard: 5 }; // A-2-3-4-5 có high card là 5
    }

    return { isStraight: false, highCard: 0 };
  }

  private getRankName(rank: number): string {
    switch (rank) {
      case 10:
        return 'Royal Flush (Sảnh chúa)';
      case 9:
        return 'Straight Flush (Thùng phá sảnh)';
      case 8:
        return 'Four of a Kind (Tứ quý)';
      case 7:
        return 'Full House (Cù lũ)';
      case 6:
        return 'Flush (Thùng)';
      case 5:
        return 'Straight (Sảnh)';
      case 4:
        return 'Three of a Kind (Bộ ba)';
      case 3:
        return 'Two Pair (Hai đôi)';
      case 2:
        return 'One Pair (Một đôi)';
      case 1:
        return 'High Card (Mậu thầu)';
      default:
        return 'Unknown';
    }
  }

  private async handleAllInInsufficientFunds(
    game: Game,
    allInPlayerId: string,
  ): Promise<void> {
    const activePlayers = game.players.filter(
      (p) => !p.hasFolded && p.id !== allInPlayerId,
    );
    const gameKey = `${game.clanId}_${game.channelId}`;

    for (const player of activePlayers) {
      if (player.id === 'DEALER') continue;

      const callAmount = game.currentBet - player.currentBet;

      // Kiểm tra số tiền trong database
      const user = await this.userRepository.findOne({
        where: { user_id: player.id },
      });
      const userAmount = user?.amount || 0;

      if (userAmount < callAmount) {
        // Gửi thông báo riêng cho người chơi không đủ tiền
        await this.sendPrivateMessage(
          player.id,
          `⚠️ **Có người all-in!** \n\n💰 Mức cược hiện tại: ${game.currentBet.toLocaleString()} 🪙\n💳 Bạn cần: ${callAmount.toLocaleString()} 🪙 để call\n💵 Bạn có: ${userAmount.toLocaleString()} 🪙\n📉 Thiếu: ${(callAmount - userAmount).toLocaleString()} 🪙\n\n🎯 **Lựa chọn của bạn:**\n- 📞 **Call**: Nếu bạn kiếm được thêm tiền\n- 📈 **All-in**: Đặt cược toàn bộ số tiền hiện có\n- 📄 **Fold**: Bỏ bài\n\n⏰ Bạn có thể suy nghĩ và hành động trong lượt của mình!`,
          game.clanId,
          game.channelId,
        );

        console.log(
          `⚠️ Player ${player.id} (${player.name}) insufficient funds for call:`,
          {
            callAmount,
            userAmount,
            shortage: callAmount - userAmount,
          },
        );

        // Người chơi sẽ được xử lý thông qua turn timeout bình thường (30s)
      }
    }
  }

  // Xử lý khi hết timeout cho người chơi không đủ tiền
  private async handleInsufficientFundsTimeout(
    game: Game,
    playerId: string,
  ): Promise<void> {
    const gameKey = `${game.clanId}_${game.channelId}`;
    const currentGame = this.activeGames.get(gameKey);

    if (!currentGame) return;

    const player = currentGame.players.find((p) => p.id === playerId);
    if (!player || player.hasFolded) return;

    // Kiểm tra lại xem người chơi đã có đủ tiền chưa
    const callAmount = currentGame.currentBet - player.currentBet;
    const user = await this.userRepository.findOne({
      where: { user_id: playerId },
    });
    const userAmount = user?.amount || 0;

    if (userAmount < callAmount) {
      // Vẫn không đủ tiền, tự động fold
      player.hasFolded = true;
      this.removeFromToAct(currentGame, playerId);

      await this.sendChannelMessage(
        currentGame.clanId,
        currentGame.channelId,
        `⏰ **${player.name}** hết thời gian và không đủ tiền để call - tự động fold!`,
      );

      await this.saveGameToDatabase(currentGame);

      // Kiểm tra xem có cần chuyển lượt không
      await this.checkAndContinueGame(currentGame);
    }

    // Xóa timeout
    const timeoutKey = `insufficient_${gameKey}_${playerId}`;
    this.insufficientFundsTimeouts.delete(timeoutKey);
  }

  // Kiểm tra và tiếp tục game nếu cần
  private async checkAndContinueGame(game: Game): Promise<void> {
    const activePlayers = game.players.filter((p) => !p.hasFolded);

    // Nếu chỉ còn 1 người, kết thúc game
    if (activePlayers.length === 1) {
      const winner = activePlayers[0];
      await this.awardPotAndRotate(game, [winner.id]);
      return;
    }

    // Nếu tất cả đã hành động xong, chuyển round
    const allMatched = activePlayers.every(
      (p) => p.currentBet === game.currentBet,
    );
    if (game.toActIds.length === 0 && allMatched) {
      await this.advanceToNextRound(game);
      return;
    }

    // Chuyển lượt cho người tiếp theo
    if (game.currentPlayerIndex < game.players.length) {
      const nextIdx = this.findNextActorIndex(game, game.currentPlayerIndex);
      game.currentPlayerIndex = nextIdx;
      await this.saveGameToDatabase(game);
      await this.sendTurnActionButtons(game);
    }
  }

  private async endGameAfterRiver(game: Game): Promise<void> {
    try {
      // Gửi bài của từng user theo rank
      await this.sendPlayerCardsByRank(game);

      // QUAN TRỌNG: Gọi showdown để xác định người thắng và thưởng tiền
      await this.handleShowdown(game);
    } catch (error) {
      console.error('Error ending game after river:', error);
    }
  }
}
