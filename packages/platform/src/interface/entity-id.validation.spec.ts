import { BadRequestException } from '@nestjs/common';
import { PartialType } from '@nestjs/swagger';
import { Type, plainToInstance } from 'class-transformer';
import { ArrayUnique, IsOptional, ValidateNested, validateSync } from 'class-validator';
import { NOT_ENTITY_IDS, sampleId } from '@jcool/testing/entity-ids';
import { IsEntityId, ParseEntityIdPipe } from './entity-id.validation';

class Line {
  @IsEntityId()
  variantId!: string;
}

class Body {
  @IsEntityId()
  userId!: string;

  @IsOptional()
  @IsEntityId({ each: true })
  @ArrayUnique()
  productIds?: string[];

  @IsOptional()
  @ValidateNested({ each: true })
  @ArrayUnique((line: Line) => line.variantId)
  @Type(() => Line)
  lines?: Line[];
}

class Patch extends PartialType(Body) {}

// What the global ValidationPipe does with a request.
function received<T extends object>(type: new () => T, body: unknown): { value: T; errors: string[] } {
  const value = plainToInstance(type, body);
  const messages = validateSync(value).flatMap(({ constraints, children = [], property }) => [
    ...Object.values(constraints ?? {}),
    ...(children.length ? [`${property} is invalid`] : []),
  ]);
  return { value, errors: messages };
}

const ID = sampleId(0xabc);
const NOT_IDS: unknown[] = [...NOT_ENTITY_IDS, '', 42, null, undefined, {}, [ID]];

describe('IsEntityId', () => {
  it('accepts an id and hands on its canonical spelling', () => {
    const { value, errors } = received(Body, { userId: ID.toUpperCase() });

    expect(errors).toEqual([]);
    expect(value.userId).toBe(ID);
  });

  it('rejects everything else', () => {
    for (const userId of NOT_IDS) expect(received(Body, { userId }).errors).toEqual(['userId must be an id']);
  });

  it('checks and rewrites each id of a list', () => {
    const { value, errors } = received(Body, { userId: ID, productIds: [sampleId(1), ID.toUpperCase()] });

    expect(errors).toEqual([]);
    expect(value.productIds).toEqual([sampleId(1), ID]);
    expect(received(Body, { userId: ID, productIds: [ID, 'nope'] }).errors).toEqual([
      'each value in productIds must be an id',
    ]);
  });

  it('lets ArrayUnique see two spellings of one id as a duplicate, nested or not', () => {
    const both = [ID, ID.toUpperCase()];

    expect(received(Body, { userId: ID, productIds: both }).errors).toHaveLength(1);
    expect(received(Body, { userId: ID, lines: both.map((variantId) => ({ variantId })) }).errors).toHaveLength(1);
  });

  it('survives PartialType', () => {
    expect(received(Patch, {}).errors).toEqual([]);
    expect(received(Patch, { userId: ID.toUpperCase() }).value.userId).toBe(ID);
    expect(received(Patch, { userId: 'nope' }).errors).toEqual(['userId must be an id']);
  });
});

describe('ParseEntityIdPipe', () => {
  const pipe = new ParseEntityIdPipe();

  it('passes an id on in its canonical spelling', () => {
    expect(pipe.transform(ID)).toBe(ID);
    expect(pipe.transform(ID.toUpperCase())).toBe(ID);
  });

  it('answers 400, not 500, on anything else', () => {
    for (const value of NOT_IDS) expect(() => pipe.transform(value)).toThrow(BadRequestException);
  });
});
