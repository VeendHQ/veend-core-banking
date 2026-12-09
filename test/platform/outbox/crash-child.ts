/**
 * Child process for the outbox crash tests: it is killed with SIGKILL at the worst moment.
 *
 *   command <name>          run CREATE_WIDGET (which emits widget.created), then die right after the commit
 *   dispatch <file>         dispatch alpha's outbox; the sink writes the event ids to <file>, then dies
 *                           before the dispatcher can mark them dispatched
 */

import { writeFileSync } from 'node:fs';
import { CommandBus } from '../../../src/platform/commands/index.js';
import { OutboxDispatcher } from '../../../src/platform/outbox/index.js';
import { principal, widgetRegistry } from '../commands/fixtures.js';

const [mode, arg] = process.argv.slice(2);

if (mode === 'command') {
  const bus = new CommandBus(widgetRegistry({ runs: 0 }));
  await bus.execute('CREATE_WIDGET', { name: arg }, { principal: principal() });
  process.kill(process.pid, 'SIGKILL');
} else if (mode === 'dispatch') {
  const dispatcher = new OutboxDispatcher({
    sink: {
      name: 'crash',
      async publish(records) {
        writeFileSync(arg, JSON.stringify(records.map((r) => r.envelope.id)));
        process.kill(process.pid, 'SIGKILL');
      }
    }
  });
  await dispatcher.dispatchTenant('alpha');
}
throw new Error(`crash-child: unexpected mode ${mode}`);
