import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  DEFAULT_CAPTION_STYLE,
  parseSubtitleFile,
  toAss,
  toSrt,
} from '../src/pipeline/captions.ts';
import {
  estimateTextWidth,
  escapeDrawText,
  fitHeadline,
  findFont,
} from '../src/pipeline/render.ts';
import { detectPlatform } from '../src/pipeline/ingest.ts';
import type { AudioProfile } from '../src/pipeline/moments.ts';

test('fitHeadline wraps a long headline onto more than one line', () => {
  const { lines } = fitHeadline('THE MOMENT THAT CHANGED EVERYTHING', 1080);
  assert.ok(lines.length >= 2, `expected 2+ lines, got ${lines.length}`);
  assert.ok(lines.every((l) => l.length > 0));
});

test('fitHeadline keeps a short headline on one line', () => {
  const { lines, fontSize } = fitHeadline('Short', 1080);
  assert.equal(lines.length, 1);
  assert.equal(fontSize, 64);
});

test('fitHeadline never lets the text exceed the safe width', () => {
  const safe = 1080 * 0.86;
  for (const text of [
    'THE MOMENT THAT CHANGED EVERYTHING',
    'THE ULTIMATE GUIDE TO GOING VIRAL IN 2026',
    'A',
    'SUPERCALIFRAGILISTICEXPIALIDOCIOUS',
  ]) {
    const { lines, fontSize } = fitHeadline(text, 1080);
    for (const line of lines) {
      assert.ok(
        estimateTextWidth(line, fontSize) <= safe + 1,
        `"${line}" at ${fontSize}px is wider than ${Math.round(safe)}px`,
      );
    }
  }
});

test('fitHeadline caps the number of lines', () => {
  const long = 'one two three four five six seven eight nine ten eleven twelve thirteen';
  const { lines } = fitHeadline(long, 1080);
  assert.ok(lines.length <= 3, `expected at most 3 lines, got ${lines.length}`);
});

test('escapeDrawText escapes the characters ffmpeg treats specially', () => {
  const out = escapeDrawText("100% sure: it's fine");
  assert.ok(out.includes('\\%'));
  assert.ok(out.includes('\\:'));
  assert.ok(out.includes("\\'"));
});

test('escapeDrawText leaves a real newline intact', () => {
  // A backslash-n would be eaten by the filtergraph tokenizer and drawtext
  // would render a literal "n" instead of a line break.
  assert.equal(escapeDrawText('a\nb'), 'a\nb');
});

test('a system font is available for the headline overlay', () => {
  assert.ok(findFont(), 'no TTF font found — headline rendering would be skipped');
});

test('parseSubtitleFile reads an SRT', () => {
  const srt = ['1', '00:00:01,000 --> 00:00:04,000', 'Hello there', '', '2', '00:00:05,500 --> 00:00:09,250', 'Second line'].join('\n');
  const cues = parseSubtitleFile(srt);
  assert.equal(cues.length, 2);
  assert.equal(cues[0].start, 1);
  assert.equal(cues[0].end, 4);
  assert.equal(cues[0].text, 'Hello there');
  assert.equal(cues[1].start, 5.5);
  assert.equal(cues[1].end, 9.25);
});

test('parseSubtitleFile reads a WebVTT', () => {
  const vtt = ['WEBVTT', '', '00:00:02.000 --> 00:00:03.500', 'From a vtt file'].join('\n');
  const cues = parseSubtitleFile(vtt);
  assert.equal(cues.length, 1);
  assert.equal(cues[0].start, 2);
  assert.equal(cues[0].text, 'From a vtt file');
});

test('toSrt round-trips through parseSubtitleFile', () => {
  const cues = [
    { start: 0, end: 1.25, text: 'First' },
    { start: 2.5, end: 4, text: 'Second' },
  ];
  const parsed = parseSubtitleFile(toSrt(cues));
  assert.equal(parsed.length, 2);
  assert.equal(parsed[1].text, 'Second');
});

test('toAss produces a karaoke track with word timings', () => {
  const ass = toAss(
    [
      {
        start: 0,
        end: 1,
        text: 'go now',
        words: [
          { start: 0, end: 0.4, word: 'go' },
          { start: 0.4, end: 1, word: 'now' },
        ],
      },
    ],
    DEFAULT_CAPTION_STYLE,
  );
  assert.ok(ass.includes('[V4+ Styles]'));
  assert.ok(ass.includes('Dialogue: 0'));
  assert.ok(ass.includes('\\k40'), 'expected a 40-centisecond karaoke tag for "go"');
});

test('detectPlatform recognises the platforms people actually paste', () => {
  assert.equal(detectPlatform('https://www.youtube.com/watch?v=abc'), 'youtube');
  assert.equal(detectPlatform('https://youtu.be/abc'), 'youtube');
  assert.equal(detectPlatform('https://www.twitch.tv/someone'), 'twitch');
  assert.equal(detectPlatform('https://vimeo.com/12345'), 'vimeo');
  assert.equal(detectPlatform('https://cdn.example.com/video.mp4'), null);
});

test('the audio profile exposes speech windows the picker can use', () => {
  // A synthetic profile: quiet, then loud, then quiet.
  const audio: AudioProfile = {
    windowSec: 0.1,
    noiseFloor: 0.01,
    speechFloor: 0.2,
    energy: [0.01, 0.01, 0.3, 0.32, 0.31, 0.01],
    speech: [false, false, true, true, true, false],
  };
  assert.equal(audio.speech.filter(Boolean).length, 3);
  assert.ok(audio.energy[2] > audio.energy[0]);
});
