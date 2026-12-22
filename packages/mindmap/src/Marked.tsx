import { Fragment } from 'react';
import type { WikiSearchHit } from '@mindblown/core';

/** A search snippet with the matched words highlighted. */
export function Marked({ text, marks }: { text: string; marks: WikiSearchHit['marks'] }) {
  return (
    <>
      {marks.map(([start, end], i) => (
        <Fragment key={start}>
          {text.slice(i === 0 ? 0 : marks[i - 1][1], start)}
          <mark style={{ background: '#fef3c7', color: '#1e293b', borderRadius: 2 }}>{text.slice(start, end)}</mark>
        </Fragment>
      ))}
      {text.slice(marks.length > 0 ? marks[marks.length - 1][1] : 0)}
    </>
  );
}
