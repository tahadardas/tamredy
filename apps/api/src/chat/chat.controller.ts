import { BadRequestException, Body, Controller, Get, Header, HttpCode, Param, ParseUUIDPipe, Post, Query, Request, ServiceUnavailableException, UseGuards } from '@nestjs/common';
import { IsIn, IsObject, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';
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

@Controller('v1')
@UseGuards(AuthGuard)
export class ChatController {
  constructor(private readonly chat: ChatService, private readonly support: PatientSupportService) {}

  private async visitOrSupport(r: AuthRequest, requestId: string, expectedAssignmentId?:string) {
    try {
      return await this.chat.getOrCreateVisitConversation(requestId, r.user!.id,expectedAssignmentId);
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
    @Query('assignmentId',new ParseUUIDPipe({optional:true})) assignmentId?: string,
  ) {
    return this.visitOrSupport(r,requestId,assignmentId);
  }

  @Get('conversations/:id/messages')
  @Header('Cache-Control','private, no-store')
  async messages(
    @Request() r: AuthRequest,
    @Param('id',ParseUUIDPipe) conversationId: string,
    @Query('limit') limit?: string,
    @Query('before',new ParseUUIDPipe({optional:true})) before?: string,
    @Query('snapshot') snapshot?:string,
  ) {
    const numLimit = limit ? parseInt(limit, 10) : 50;
    if (snapshot==='1') return this.chat.getSnapshot(r.user!.id,conversationId,numLimit,before);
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
    const convId = body.conversationId;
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
  async uploadAttachment(
    @Request() r: AuthRequest,
    @Param('id',ParseUUIDPipe) conversationId: string,
  ) {
    await this.chat.assertMembership(r.user!.id,conversationId,'UPLOAD');
    throw new ServiceUnavailableException({code:'CHAT_ATTACHMENTS_DISABLED'});
  }
}
