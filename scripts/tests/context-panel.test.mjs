import assert from 'node:assert/strict';
import test from 'node:test';
import {
  clampContextPanelWidth,
  DEFAULT_CONTEXT_PANEL_WIDTH,
  MAX_CONTEXT_PANEL_WIDTH,
  MIN_CONTEXT_PANEL_WIDTH,
} from '../../app/frontend/src/components/common/context-panel/types.ts';

test('clampContextPanelWidth bounds panel width between min and max', () => {
  assert.equal(clampContextPanelWidth(Number.NaN), DEFAULT_CONTEXT_PANEL_WIDTH);
  assert.equal(clampContextPanelWidth(120), MIN_CONTEXT_PANEL_WIDTH);
  assert.equal(clampContextPanelWidth(360), 360);
  assert.equal(clampContextPanelWidth(900), MAX_CONTEXT_PANEL_WIDTH);
});
