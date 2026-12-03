import { BadRequestException, Body, Controller, Get, Header, HttpCode, Param, ParseUUIDPipe, Post, Query, Request, UseGuards } from '@nestjs/common';
import { IsIn, IsNumber, IsObject, IsOptional, IsString, IsUUID, MaxLength, Min } from 'class-validator';
import { AuthGuard, AuthRequest } from '../auth/auth.guard.js';
import { ChatService } from './chat.service.js';
import { PatientSupportService } from './patient-support.service.js';

class SendMessageDto {
  @IsString()
  @MaxLength(4000)
  content!: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  clientMessageId?: string;

  @IsOptional()
  @IsIn(['TEXT', 'IMAGE', 'PDF', 'DOCUMENT', 'LOCATION', 'VOICE_NOTE'])
  messageType?: 'TEXT' | 'IMAGE' | 'PDF' | 'DOCUMENT' | 'LOCATION' | 'VOICE_NOTE';

  @IsOptional()
  @IsString()
  @MaxLength(500)
  attachmentUrl?: string;

  @IsOptional()
  @IsObject()
  attachmentMeta?: Record<string, unknown>;

  @IsOptional()
  @IsUUID()
  replyToMessageId?: string;
}

class RequestChatMessageDto extends SendMessageDto {
  @IsOptional()
  @IsUUID()
  requestId?: string;

  @IsOptional()
  @IsUUID()
  conversationId?: string;
}

class MarkReadDto {
  @IsUUID()
  messageId!: string;
}

class AttachmentMetadataDto {
  @IsString()
  @MaxLength(255)
  filename!: string;

  @IsString()
  @MaxLength(100)
  mimeType!: string;

  @IsNumber()
  @Min(1)
  sizeBytes!: number;

  @IsOptional()
  isPrescription?: boolean;
}

@Controller('v1')
@UseGuards(AuthGuard)
export class ChatController {
  constructor(private readonly chat: ChatService, private readonly support: PatientSupportService) {}

  private async visitOrSupport(r: AuthRequest, requestId: string) {
    try {
      return await this.chat.getOrCreateVisitConversation(requestId, r.user!.id);
    } catch (error) {
      if (r.user!.role !== 'PATIENT' || !(error instanceof BadRequestException) ||
        (error.getResponse() as {code?: string}).code !== 'NO_ASSIGNED_NURSE_YET') throw error;
      return this.support.open(r.user!.id);
    }
  }

  @Get('conversations')
  @Header('Cache-Control','private, no-store')
  async list(@Request() r: AuthRequest) {
    return this.chat.listUserConversations(r.user!.id);
  }

  @Post('conversations/visit/:requestId')
  async openVisitConversation(
    @Request() r: AuthRequest,
    @Param('requestId',ParseUUIDPipe) requestId: string,
  ) {
    return this.visitOrSupport(r,requestId);
  }

  @Get('conversations/:id/messages')
  @Header('Cache-Control','private, no-store')
  async messages(
    @Request() r: AuthRequest,
    @Param('id',ParseUUIDPipe) conversationId: string,
    @Query('limit') limit?: string,
    @Query('before',new ParseUUIDPipe({optional:true})) before?: string,
  ) {
    const numLimit = limit ? parseInt(limit, 10) : 50;
    return this.chat.getMessages(r.user!.id, conversationId, numLimit, before);
  }

  @Get('chat/requests/:requestId/messages')
  @Header('Cache-Control','private, no-store')
  async requestMessages(
    @Request() r: AuthRequest,
    @Param('requestId',ParseUUIDPipe) requestId: string,
  ) {
    const conv = await this.visitOrSupport(r,requestId);
    return this.chat.getMessages(r.user!.id, conv.id, 50);
  }

  @Post('chat/messages')
  @HttpCode(201)
  async postChatMessage(
    @Request() r: AuthRequest,
    @Body() body: RequestChatMessageDto,
  ) {
    let convId = body.conversationId;
    if (!convId && body.requestId) {
      const conv = await this.visitOrSupport(r,body.requestId);
      convId = conv.id;
    }
    if (!convId) throw new BadRequestException({code:'CHAT_CONVERSATION_REQUIRED'});
    return this.chat.sendMessage(r.user!.id, convId, body);
  }

  @Post('conversations/:id/messages')
  @HttpCode(201)
  async sendMessage(
    @Request() r: AuthRequest,
    @Param('id',ParseUUIDPipe) conversationId: string,
    @Body() body: SendMessageDto,
  ) {
    return this.chat.sendMessage(r.user!.id, conversationId, body);
  }

  @Post('conversations/:id/read')
  @HttpCode(200)
  async markRead(
    @Request() r: AuthRequest,
    @Param('id',ParseUUIDPipe) conversationId: string,
    @Body() body: MarkReadDto,
  ) {
    return this.chat.markRead(r.user!.id, conversationId, body.messageId);
  }

  @Post('conversations/:id/attachments')
  @HttpCode(201)
  async uploadAttachment(
    @Request() r: AuthRequest,
    @Param('id',ParseUUIDPipe) conversationId: string,
    @Body() body: AttachmentMetadataDto,
  ) {
    await this.chat.assertMembership(r.user!.id, conversationId,'UPLOAD');

    // Validate size (max 10MB)
    if (body.sizeBytes > 10 * 1024 * 1024) {
      throw new Error('ATTACHMENT_TOO_LARGE: Max 10MB allowed');
    }

    // Ban executables and unsafe types
    const allowedMime = [
      'image/jpeg', 'image/png', 'image/webp',
      'application/pdf', 'application/msword',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    ];

    if (!allowedMime.includes(body.mimeType)) {
      throw new Error('UNSUPPORTED_MIME_TYPE: Only medical documents, PDFs, and images are permitted');
    }

    // Generate secure opaque storage token
    const storageKey = `att_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    const authorizedDownloadUrl = `/v1/attachments/${storageKey}`;

    return {
      storageKey,
      authorizedDownloadUrl,
      isPrescription: Boolean(body.isPrescription),
    };
  }
}
