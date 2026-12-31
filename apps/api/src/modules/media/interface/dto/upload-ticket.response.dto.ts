import { ApiProperty } from '@nestjs/swagger';
import type { InitiateUploadResult } from '../../application/use-cases/initiate-upload.use-case';

export class UploadTicketResponseDto {
  @ApiProperty({ example: '01a2ba95-d0b7-7450-b3d4-8a7aea122401' })
  assetId!: string;

  @ApiProperty({ description: 'PUT the bytes here directly. They never pass through this API.' })
  uploadUrl!: string;

  @ApiProperty({
    description:
      'Send these headers verbatim — they are covered by the signature, so any other value is refused. ' +
      'The URL writes once: a 412 from it means the bytes are already there, so confirm the upload.',
    example: { 'Content-Type': 'image/webp', 'If-None-Match': '*' },
  })
  headers!: Record<string, string>;

  @ApiProperty({ description: 'Seconds the URL stays valid.' })
  expiresInSec!: number;

  static from(result: InitiateUploadResult): UploadTicketResponseDto {
    return { ...result };
  }
}
