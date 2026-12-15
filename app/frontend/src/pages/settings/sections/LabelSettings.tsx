import type { LocalProfile } from '@/app/App';
import { Badge } from '@/components/reui/badge';
import { usesExampleData, usesLiveData } from '@/config/data-source';
import { exampleMailLabels } from '@/features/mail/data/mail-labels';
import { SettingsGroup, SettingsRow } from '../components/SettingsGroup';

export interface LabelSettingsProps {
  profile: LocalProfile;
}

export function LabelSettings({ profile }: LabelSettingsProps) {
  const labels = (usesExampleData(profile) ? exampleMailLabels() : []) as readonly string[];
  return (
    <SettingsGroup id="workspace-mail-labels" title="邮件标签">
      <SettingsRow title="可用标签">
        {labels.length ? (
          <ul className="flex flex-wrap gap-2">
            {labels.map((label) => (
              <li key={label}>
                <Badge variant="outline">{label}</Badge>
              </li>
            ))}
          </ul>
        ) : (
          <small>{usesLiveData(profile) ? '真实标签尚未接入' : '暂无标签'}</small>
        )}
      </SettingsRow>
    </SettingsGroup>
  );
}
