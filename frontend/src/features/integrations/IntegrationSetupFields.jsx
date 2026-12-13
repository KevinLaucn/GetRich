import { useState } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import { Field, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from '@/components/ui/input-group';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';

function CredentialField({ id, label, disabled, ...input }) {
  const [visible, setVisible] = useState(false);
  return (
    <InputGroup>
      <InputGroupInput
        id={id}
        type={visible ? 'text' : 'password'}
        disabled={disabled}
        maxLength={4096}
        autoComplete="off"
        spellCheck={false}
        autoCapitalize="none"
        {...input}
      />
      <InputGroupAddon align="inline-end">
        <InputGroupButton
          size="icon-xs"
          disabled={disabled}
          aria-label={visible ? '隐藏 ' + label : '显示 ' + label}
          onClick={() => setVisible(!visible)}
        >
          {visible ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
        </InputGroupButton>
      </InputGroupAddon>
    </InputGroup>
  );
}

export function IntegrationSetupFields({
  prefix,
  setup,
  values,
  errors,
  secureContext,
  locked,
  hasStoredCredential,
  onEdit,
}) {
  const fields = [{ id: 'name', label: '连接名称', kind: 'text' }, ...(setup.fields ?? [])];
  return (
    <FieldGroup className="gap-4">
      {fields.map(({ id: field, label, kind, options }) => {
        const id = prefix + '-' + field;
        const value = values[field] ?? '';
        const error = errors[field];
        const errorId = id + '-error';
        const invalid = {
          'aria-invalid': !!error,
          'aria-describedby': error ? errorId : undefined,
        };
        const input = { ...invalid, value, onChange: (event) => onEdit(field, event.target.value) };
        return (
          <Field key={id} data-invalid={error ? true : undefined}>
            <FieldLabel htmlFor={id}>{label}</FieldLabel>
            {kind === 'select' ? (
              <Select
                disabled={locked}
                value={value || null}
                onValueChange={(next) => onEdit(field, next ?? '')}
                items={options}
              >
                <SelectTrigger id={id} {...invalid}>
                  <SelectValue placeholder="请选择" />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    {options.map(({ value, label }) => (
                      <SelectItem key={value} value={value}>
                        {label}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
            ) : kind === 'secret' ? (
              <CredentialField
                id={id}
                label={label}
                disabled={locked || !secureContext}
                placeholder={hasStoredCredential ? 'API Key 已保存' : undefined}
                {...input}
              />
            ) : (
              <Input disabled={locked} id={id} maxLength={120} {...input} />
            )}
            {error && <FieldError id={errorId}>{error}</FieldError>}
          </Field>
        );
      })}
    </FieldGroup>
  );
}
