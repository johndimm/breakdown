"use client";

import React from "react";

interface DimensionProps {
  name: string;
  label?: string;
  count: number;
  isGroupBy: boolean;
  selectedValue: string | null;
  dimValues: string[];
  lastFilter: string | null;
  title: string;
  onSetGroupBy: () => void;
  onAddFilter: (dim: string, value: string) => void;
  onRemoveFilter: (dim: string) => void;
  onSlideDim: (dim: string, currentValue: string, direction: number) => void;
}

export default function Dimension({
  name,
  label,
  count,
  isGroupBy,
  selectedValue,
  dimValues,
  lastFilter,
  title,
  onSetGroupBy,
  onAddFilter,
  onRemoveFilter,
  onSlideDim,
}: DimensionProps) {
  let titleClass = "dim-normal";
  if (isGroupBy) titleClass = "dim-groupby";

  const nameSpaced = (label || name).replace(/_/g, " ");

  return (
    <div className="dimension">
      <div className={titleClass} onClick={onSetGroupBy}>
        <div className="dim-table">
          <span className="dim-name" title={title}>
            {nameSpaced}
          </span>
          <span className="dim-count">{count}</span>
        </div>
      </div>

      {selectedValue != null && (
        <div className="selected-value-row">
          {name === lastFilter && (
            <div className="arrows-div">
              <span
                className="arrow"
                onClick={() => onSlideDim(name, selectedValue, -1)}
              >
                &#x25C0;
              </span>
              <span
                className="arrow"
                onClick={() => onSlideDim(name, selectedValue, 1)}
              >
                &#x25B6;
              </span>
            </div>
          )}
          <div
            className="selected-value"
            onClick={() => onRemoveFilter(name)}
            title="Click to remove filter"
          >
            {selectedValue === "" ? "(blank)" : selectedValue} <span className="remove-x">&times;</span>
          </div>
        </div>
      )}
    </div>
  );
}
