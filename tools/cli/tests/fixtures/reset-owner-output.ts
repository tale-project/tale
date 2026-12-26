import { setReporterLevel } from '@tale/shared/tux';

import { resetOwner } from '../../src/lib/actions/reset-owner';
import { setProjectId } from '../../src/lib/project/project-context';
import { dockerRuntime } from '../../src/lib/runtime/docker/docker-runtime';

const password = process.env.TALE_TEST_OWNER_PASSWORD;
if (!password) throw new Error('Missing reset-owner fixture password');

setProjectId('tale');
setReporterLevel('verbose');
await resetOwner({ password, runtime: dockerRuntime });
