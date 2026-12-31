import { cleanup, configure } from '@testing-library/react';
import { afterEach } from 'vitest';

// testing-library registers its own cleanup when it is first imported, and a
// worker imports it once for all the files it runs.
afterEach(() => {
  cleanup();
});

// How long `findBy…` and `waitFor` look before they give up. The default of one
// second is over before a busy machine has rendered; what is there is found at
// once either way.
configure({ asyncUtilTimeout: 10_000 });
