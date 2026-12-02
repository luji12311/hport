import { CaretDown } from '@phosphor-icons/react';
import { useId, useState } from 'react';
import { getVisibleProjectNames, type SourceProjectSummary as SourceProjectSummaryData } from '../lib/projectSummary';
import { cx } from '../lib/format';

const PROJECT_NAME_LIMIT = 3;

export function SourceProjectSummary({ summary }: { summary: SourceProjectSummaryData }) {
  const [expanded, setExpanded] = useState(false);
  const listId = useId();
  const visibleNames = getVisibleProjectNames(summary.names, expanded, PROJECT_NAME_LIMIT);
  const hiddenCount = Math.max(0, summary.names.length - PROJECT_NAME_LIMIT);

  return (
    <span className="source-project-summary">
      <span className="source-project-summary-label">{summary.label}</span>
      {summary.names.length > 0 && (
        <span className="source-project-names" id={listId}>
          {visibleNames.map((name, index) => (
            <span className="source-project-name" key={`${name}-${index}`} title={name}>{name}</span>
          ))}
        </span>
      )}
      {hiddenCount > 0 && (
        <button
          type="button"
          className="source-project-toggle"
          aria-expanded={expanded}
          aria-controls={listId}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            setExpanded((current) => !current);
          }}
        >
          {expanded ? '收起' : `展开其余 ${hiddenCount} 个`}
          <CaretDown aria-hidden="true" />
        </button>
      )}
    </span>
  );
}
