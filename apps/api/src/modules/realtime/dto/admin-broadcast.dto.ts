import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
  ValidateNested,
} from 'class-validator';

export type BroadcastAudience = 'ALL_VENDORS' | 'ALL_CUSTOMERS' | 'ALL_DELIVERY' | 'ALL_USERS';

export class BroadcastVariantDto {
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  title!: string;

  @IsString()
  @MinLength(4)
  @MaxLength(600)
  body!: string;
}

export class AdminBroadcastDto {
  @IsIn(['ALL_VENDORS', 'ALL_CUSTOMERS', 'ALL_DELIVERY', 'ALL_USERS'])
  audience!: BroadcastAudience;

  @IsString()
  @MinLength(2)
  @MaxLength(120)
  title!: string;

  @IsString()
  @MinLength(4)
  @MaxLength(600)
  body!: string;

  @IsOptional()
  @IsString()
  @MaxLength(160)
  actionRoute?: string;

  @IsOptional()
  @IsBoolean()
  sendSms?: boolean;

  @IsOptional()
  @IsBoolean()
  varyWithAi?: boolean;

  @IsOptional()
  @IsIn(['WARM', 'FORMAL', 'CONCISE', 'MOTIVATING', 'PROMOTIONAL'])
  tone?: 'WARM' | 'FORMAL' | 'CONCISE' | 'MOTIVATING' | 'PROMOTIONAL';

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(4)
  @ValidateNested({ each: true })
  @Type(() => BroadcastVariantDto)
  variants?: BroadcastVariantDto[];
}
