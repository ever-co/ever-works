import { IsIn } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';
import { RELAY_NAMES, type RelayName } from './relay-token.service';

/** `POST /api/auth/relay-token` body. */
export class CreateRelayTokenDto {
    @ApiProperty({
        description: 'The AI relay the token is for. The token is bound to this name.',
        enum: RELAY_NAMES,
        example: 'mcp',
    })
    @IsIn(RELAY_NAMES as unknown as string[])
    relay: RelayName;
}
