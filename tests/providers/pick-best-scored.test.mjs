import assert from 'node:assert/strict';
import { test } from 'node:test';

const { pickBestScored } = await import('../../dist/providers/core/helpers.js');

// Tiene solo il punteggio migliore, e niente se sotto la soglia passata da fuori.
const REVIEW_SCORE = 0.5;

test('pickBestScored: tiene solo il migliore, sopra soglia', () => {
  const scored = [
    { result: 'a', score: 1 },
    { result: 'b', score: 0.9 },
    { result: 'c', score: 1 },
  ];
  assert.deepEqual(pickBestScored(scored, REVIEW_SCORE), ['a', 'c']);
});

test('pickBestScored: sotto soglia non passa niente', () => {
  assert.deepEqual(pickBestScored([{ result: 'a', score: 0.49 }], REVIEW_SCORE), []);
});

test('pickBestScored: lista vuota', () => {
  assert.deepEqual(pickBestScored([], REVIEW_SCORE), []);
});

test('la soglia arriva da fuori e il confronto è >=', () => {
  assert.deepEqual(pickBestScored([{ result: 'a', score: REVIEW_SCORE }], REVIEW_SCORE), ['a']);
  assert.deepEqual(pickBestScored([{ result: 'a', score: 0.9 }], 0.95), []);
});
