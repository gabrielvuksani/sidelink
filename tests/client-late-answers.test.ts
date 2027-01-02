// What a page shows when answers come late or in another order. These use the real lists and the real calls
// below them, so nothing in between can hand back an old answer unseen.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../src/client/src/lib/api';
import { findDevices, lists } from '../src/client/src/lib/lists';
import { endLogin } from '../src/client/src/lib/login';
import { answerByHand, settle } from './support/by-hand';

let sideLink: ReturnType<typeof answerByHand>;
beforeEach(() => { endLogin(); sideLink = answerByHand(); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

const device = (name: string) => ({ udid: name, name });
const names = () => { const now = lists.devices.get(); return now.state === 'loaded' ? { names: now.value.found.map(({ name }) => name), problem: now.problem } : now.state; };
const asked = () => sideLink.of('GET /devices');

describe('a list that is asked for more than once', () => {
  it('shows the newest answer when the one before it comes last, also after coming back', async () => {
    void lists.devices.read();
    void lists.devices.read();
    await asked()[1].answer([device('new')]);
    await asked()[0].answer([device('old')]);
    expect(names()).toEqual({ names: ['new'], problem: null });

    // The page is left and opened again. It may not get the old answer from anywhere.
    void lists.devices.read();
    await settle();
    expect(names()).toEqual({ names: ['new'], problem: null });
    expect(asked()).toHaveLength(3);
  });

  it('does not take an answer from before a change for how it is after it', async () => {
    void lists.devices.read();
    const pairing = api.pairDevice('phone');
    await sideLink.asked[1].answer(null);
    await pairing;
    void lists.devices.read();
    await asked()[0].answer([device('before')]);
    await asked()[1].answer([device('after')]);
    expect(names()).toEqual({ names: ['after'], problem: null });
    void lists.devices.read();
    await settle();
    expect(names()).toEqual({ names: ['after'], problem: null });
  });

  it('says that the last look failed, also when an older answer comes after it', async () => {
    void lists.devices.read();
    void lists.devices.read();
    await asked()[1].lose();
    await asked()[0].answer([device('old')]);
    expect(names()).toEqual({ names: ['old'], problem: expect.stringContaining('SideLink') });
    void lists.devices.read();
    await asked()[2].answer([device('now')]);
    expect(names()).toEqual({ names: ['now'], problem: null });
  });

  it('asks again each time, so an answer never gets older than its question', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    void lists.devices.read();
    vi.setSystemTime(9_000);
    await asked()[0].answer([device('a')]);
    expect(lists.devices.get()).toMatchObject({ at: 1_000 });
  });

  it('shows a device that went away while SideLink was still looking', async () => {
    const finding = findDevices();
    await sideLink.of('POST /devices/refresh')[0].answer([device('gone'), device('here')]);
    await asked()[0].answer([device('here'), { ...device('from before'), isUncertain: true }]);
    // The message counts what SideLink sees now.
    expect((await finding).map(({ name }) => name)).toEqual(['here']);
    expect(names()).toEqual({ names: ['here', 'from before'], problem: null });

    const unsure = expect(findDevices()).rejects.toThrow('did not answer');
    await sideLink.of('POST /devices/refresh')[1].answer([device('here')]);
    await asked()[1].lose();
    await unsure;
  });
});
