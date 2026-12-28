import assert from 'node:assert/strict';

// Check the reading column against its own pane, excluding the sidebar and scrollbar.
export async function assertCenteredContent(evaluate, selector) {
  const layout = await evaluate(`(() => {
    const content = document.querySelector(${JSON.stringify(selector)});
    if (!content) return null;
    const pane = content.parentElement;
    const start = pane.getBoundingClientRect().left + pane.clientLeft;
    const box = content.getBoundingClientRect();
    return {
      left: box.left - start,
      right: start + pane.clientWidth - box.right,
      width: box.width,
      limit: parseFloat(getComputedStyle(content).maxInlineSize),
    };
  })()`);
  assert.ok(layout, `Missing content: ${selector}`);
  assert.equal(layout.width, layout.limit, `${selector} must reach its width limit on wide screens`);
  assert.ok(layout.left > 0 && Math.abs(layout.left - layout.right) <= 1,
    `${selector} must be centered in its pane: ${JSON.stringify(layout)}`);
}
