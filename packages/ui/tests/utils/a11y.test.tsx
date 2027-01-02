import { render, screen } from '@testing-library/react';
import { useEffect, useState } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { checkAccessibility } from './a11y';

// React objects to an update outside `act` only while this is set.
// testing-library sets it for the first file of a worker alone.
vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

/** A line that changes on a timer, as a page does when a notice leaves. */
function LateLine() {
  const [line, setLine] = useState('Loading');
  useEffect(() => {
    const timer = setTimeout(() => setLine('Loaded'), 0);
    return () => clearTimeout(timer);
  }, []);
  return <p>{line}</p>;
}

describe('checkAccessibility', () => {
  it('lets the page change while axe looks at it', async () => {
    const objections = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { container } = render(<LateLine />);

    await checkAccessibility(container);

    expect(await screen.findByText('Loaded')).toBeVisible();
    expect(objections).not.toHaveBeenCalled();
  });
});
