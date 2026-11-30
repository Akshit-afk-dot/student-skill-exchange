import { describe, expect, it } from 'vitest';
import { meetingLinkSchema } from '../../src/modules/sessions/controller';

const parse = (value: unknown) => meetingLinkSchema.safeParse(value);

describe('meeting links', () => {
  it('accepts a link pasted without https://, and adds it', () => {
    expect(parse('meet.google.com/abc-defg-hij').data).toBe('https://meet.google.com/abc-defg-hij');
    expect(parse('  zoom.us/j/123456789  ').data).toBe('https://zoom.us/j/123456789');
  });

  it('keeps a full link as it is', () => {
    expect(parse('https://meet.google.com/abc-defg-hij').data).toBe('https://meet.google.com/abc-defg-hij');
    expect(parse('http://example.com/room').data).toBe('http://example.com/room');
  });

  it('treats an empty box as no link', () => {
    expect(parse('   ').success).toBe(true);
    expect(parse('   ').data).toBeUndefined();
  });

  it('refuses things that are not web links', () => {
    expect(parse('hello').success).toBe(false);
    expect(parse('javascript:alert(1)').success).toBe(false);
    expect(parse('ftp://files.example.com/x').success).toBe(false);
  });
});
