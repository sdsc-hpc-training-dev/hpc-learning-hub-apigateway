import { BadRequestException, ConflictException } from '@nestjs/common';
import {
  normalizeName,
  validName,
  vocabulary,
  vocabularyVersion,
  type Group,
  type Choices,
} from './vocabulary';
export { vocabularyVersion };

export function preferredName(input: unknown) {
  if (typeof input !== 'string') throw new BadRequestException();
  const name = normalizeName(input);
  if (!validName(name)) throw new BadRequestException();
  return name;
}
export function applyPreferences(
  previous: Choices,
  patch: unknown,
  version: unknown,
): Choices {
  if (version !== vocabularyVersion) throw new ConflictException();
  if (!patch || typeof patch !== 'object' || Array.isArray(patch))
    throw new BadRequestException();
  let result = { ...previous };
  const allowed = new Map<string, string[]>(
    Object.entries(vocabulary).map(([k, v]) => [k, Object.keys(v)]),
  );
  for (const [key, values] of Object.entries(patch) as [Group, unknown][]) {
    const keys = allowed.get(key);
    if (
      !keys ||
      !Array.isArray(values) ||
      values.length > keys.length ||
      values.some((v) => typeof v !== 'string' || !keys.includes(v)) ||
      new Set(values).size !== values.length ||
      (values.length > 1 &&
        (key === 'experience' ||
          (key === 'resources' && values.includes('none'))))
    )
      throw new BadRequestException();
    result = { ...result, [key]: keys.filter((id) => values.includes(id)) };
  }
  return result;
}
export function retryAfter(window: Date[], now: number): number {
  const sent = window
    .map((d) => d.getTime())
    .filter((t) => t > now - 3600000)
    .sort((a, b) => b - a);
  return Math.ceil(
    Math.max(
      0,
      (sent[0] ?? -Infinity) + 60000 - now,
      (sent[4] ?? -Infinity) + 3600000 - now,
    ) / 1000,
  );
}
