import { mailWorkflowLabels } from '../../../config/mail-views.ts';
import { mailSeed } from './mail-fixtures.ts';

export function exampleMailLabels(): string[] {
  const tags = mailSeed()
    .map(({ tag }) => tag)
    .filter((tag): tag is string => Boolean(tag))
    .sort();
  return [...new Set([...mailWorkflowLabels, ...tags])];
}
