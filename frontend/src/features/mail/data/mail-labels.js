import { mailWorkflowLabels } from '../../../config/mail-views.js';
import { mailSeed } from './mail-fixtures.js';

export function exampleMailLabels() {
  const tags = mailSeed()
    .map(({ tag }) => tag)
    .filter(Boolean)
    .sort();
  return [...new Set([...mailWorkflowLabels, ...tags])];
}
