import type { ReactNode } from 'react';
import type { Session } from '../engine/session';
import { Upload } from 'lucide-react';
export type Props = { s: Session };
export function Num({
  label,
  value,
  set,
  min = -100000,
  max = 100000,
  step = 0.1,
}: {
  label: string;
  value: number;
  set: (v: number) => void;
  min?: number;
  max?: number;
  step?: number;
}) {
  const display = +value.toFixed(4);
  return (
    <label>
      {label}
      <input
        type="number"
        key={display}
        min={min}
        max={max}
        step={step}
        defaultValue={display}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur();
        }}
        onBlur={(e) => {
          const v = e.target.valueAsNumber;
          if (!Number.isFinite(v) || v < min || v > max || (step === 1 && !Number.isInteger(v)))
            e.target.value = String(display);
          else if (v !== display) set(v);
        }}
      />
    </label>
  );
}
export function Field({
  label,
  value,
  set,
  placeholder,
}: {
  label: string;
  value: string;
  set: (v: string) => void;
  placeholder?: string;
}) {
  return (
    <label>
      {label}
      <input
        key={value}
        defaultValue={value}
        placeholder={placeholder}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur();
        }}
        onBlur={(e) => {
          if (e.target.value !== value) set(e.target.value);
        }}
      />
    </label>
  );
}
export function Range({
  label,
  value,
  set,
  min = 0,
  max = 1,
  step = 0.01,
}: {
  label: string;
  value: number;
  set: (v: number) => void;
  min?: number;
  max?: number;
  step?: number;
}) {
  return (
    <label className="range">
      {label}
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => set(+e.target.value)}
      />
      <output>{value}</output>
    </label>
  );
}
export function UploadFiles({
  label,
  accept,
  read,
  s,
  multiple = false,
}: {
  label: ReactNode;
  accept: string;
  read: (f: File[]) => Promise<void>;
  multiple?: boolean;
} & Props) {
  return (
    <label className="upload">
      <Upload size={14} />
      {label}
      <input
        type="file"
        aria-label={String(label)}
        multiple={multiple}
        accept={accept}
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          e.target.value = '';
          if (files.length) void read(files).catch(s.error);
        }}
      />
    </label>
  );
}
export function Entry({
  value,
  save,
  type = 'text',
  label,
  min,
  max,
  step,
  placeholder,
}: {
  value?: string | number;
  save: (v: string) => void;
  type?: string;
  label: string;
  min?: number;
  max?: number;
  step?: number;
  placeholder?: string;
}) {
  return (
    <input
      key={String(value ?? '')}
      type={type}
      aria-label={label}
      placeholder={placeholder}
      min={min}
      max={max}
      step={step}
      defaultValue={value ?? ''}
      onKeyDown={(e) => {
        if (e.key === 'Enter') e.currentTarget.blur();
      }}
      onBlur={(e) => {
        const next = e.target.value.trim();
        if (next !== String(value ?? '')) save(next);
      }}
    />
  );
}
export function DescriptionField({
  value,
  save,
  label = 'Description',
  placeholder = 'Describe this entry for players and designers…',
  className = 'rpg-desc-field',
}: {
  value?: string;
  save: (v: string) => void;
  label?: string;
  placeholder?: string;
  className?: string;
}) {
  return (
    <label className={className}>
      {label}
      <textarea
        key={value ?? ''}
        aria-label={label}
        rows={3}
        placeholder={placeholder}
        defaultValue={value ?? ''}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) e.currentTarget.blur();
        }}
        onBlur={(e) => {
          const next = e.target.value.trim();
          if (next !== (value ?? '')) save(next);
        }}
      />
    </label>
  );
}
export function nameFor(title: string, original: string, dict: object) {
  const name = window.prompt(title, original)?.trim();
  if (!name || ['__proto__', 'prototype', 'constructor'].includes(name)) return;
  if (Object.hasOwn(dict, name) && !confirm('Replace ' + name + '?')) return;
  return name;
}
