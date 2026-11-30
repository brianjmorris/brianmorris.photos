import type { ChangeEvent } from 'react';
import type { ExportMetadataFields } from '../../photo-review/derivative-metadata.ts';

const groups: {
  title: string;
  fields: {
    name: keyof ExportMetadataFields;
    label: string;
    limit: number;
    multiline?: boolean;
  }[];
}[] = [
  {
    title: 'Attribution',
    fields: [
      {
        name: 'creators',
        label: 'Creators (one per line)',
        limit: 3215,
        multiline: true,
      },
      { name: 'credit', label: 'Credit line', limit: 1000 },
      {
        name: 'copyrightOwners',
        label: 'Copyright owners (up to three, one per line)',
        limit: 602,
        multiline: true,
      },
      { name: 'copyrightNotice', label: 'Copyright notice', limit: 1000 },
    ],
  },
  {
    title: 'Description',
    fields: [
      { name: 'title', label: 'Title', limit: 300 },
      { name: 'caption', label: 'Caption', limit: 10000, multiline: true },
      {
        name: 'keywords',
        label: 'Keywords (one per line)',
        limit: 12863,
        multiline: true,
      },
    ],
  },
  {
    title: 'Location shown',
    fields: [
      { name: 'place', label: 'Place name', limit: 200 },
      { name: 'city', label: 'City', limit: 200 },
      { name: 'region', label: 'Province, state or region', limit: 200 },
      { name: 'country', label: 'Country', limit: 200 },
    ],
  },
];

interface Props {
  fields: ExportMetadataFields;
  captureDate: string;
  disabled: boolean;
  canApply: boolean;
  onChange: (name: keyof ExportMetadataFields, value: string) => void;
  onLoad: () => void;
  onApply: () => void;
}

export default function DerivativeMetadataFields({
  fields,
  captureDate,
  disabled,
  canApply,
  onChange,
  onLoad,
  onApply,
}: Props) {
  return (
    <details className="derivative-metadata">
      <summary>JPEG metadata</summary>
      <p>
        Filled fields travel with the downloaded JPEG. GPS coordinates stay
        private. Loading saved details refreshes the export fields.
      </p>
      <button
        type="button"
        className="secondary"
        disabled={disabled}
        onClick={onLoad}
      >
        Load saved photo details
      </button>
      {groups.map(({ title, fields: groupFields }) => (
        <fieldset key={title} disabled={disabled}>
          <legend>{title}</legend>
          <div className="derivative-metadata-fields">
            {groupFields.map(({ name, label, limit, multiline }) => {
              const props = {
                value: fields[name],
                maxLength: limit,
                onChange: (
                  event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>,
                ) => onChange(name, event.currentTarget.value),
              };
              return (
                <label key={name}>
                  {label}
                  {multiline ? (
                    <textarea {...props} rows={2} />
                  ) : (
                    <input {...props} type="text" />
                  )}
                </label>
              );
            })}
          </div>
        </fieldset>
      ))}
      {captureDate && (
        <label className="derivative-capture-choice">
          <input
            type="checkbox"
            disabled={disabled}
            checked={!!fields.captureDate}
            onChange={(event) =>
              onChange(
                'captureDate',
                event.currentTarget.checked ? captureDate : '',
              )
            }
          />
          Include saved capture date ({captureDate.replace('T', ' ')})
        </label>
      )}
      <button
        type="button"
        className="secondary"
        disabled={disabled || !canApply}
        onClick={onApply}
      >
        Apply JPEG metadata
      </button>
    </details>
  );
}
