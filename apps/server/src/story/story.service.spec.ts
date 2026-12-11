import { Logger } from '@nestjs/common';
import { getModelToken } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import { StoryErrorCode } from '@frequency/contracts';
import { Types } from 'mongoose';
import { StoryQueueService } from './story-queue.service';
import { PENDING_RETRY_AFTER_MS } from './story.domain';
import { Story } from './story.schema';
import { StoryService } from './story.service';

describe('StoryService.submit', () => {
  const exec = jest.fn();
  const stories = {
    findOne: jest.fn(() => ({ lean: () => ({ exec }) })),
    create: jest.fn(),
  };
  const queue = { enqueue: jest.fn(), remove: jest.fn(), pushRecent: jest.fn() };
  let service: StoryService;

  const payload = { clientRequestId: 'req-1', content: ' hi ', nickname: 'dj' };
  const storedDoc = {
    _id: new Types.ObjectId(),
    clientRequestId: 'req-1',
    frequency: 97.3,
    content: 'hi',
    nickname: 'dj',
    queuePosition: 2,
    submittedAt: new Date('2026-12-10T00:00:00.000Z'),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    exec.mockReset();
    queue.enqueue.mockReset();
    queue.remove.mockReset();
    stories.create.mockReset();
    queue.pushRecent.mockReset();
    queue.pushRecent.mockResolvedValue(undefined);
    const moduleRef = await Test.createTestingModule({
      providers: [
        StoryService,
        { provide: getModelToken(Story.name), useValue: stories },
        { provide: StoryQueueService, useValue: queue },
      ],
    }).compile();
    service = moduleRef.get(StoryService);
  });

  it('rejects invalid content without touching Mongo or Redis', async () => {
    const out = await service.submit(97.3, { clientRequestId: 'r', content: '  ' });
    expect(out).toEqual({
      ack: { ok: false, error: { code: StoryErrorCode.ContentEmpty, message: 'content is empty' } },
      submitted: null,
    });
    expect(stories.findOne).not.toHaveBeenCalled();
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(queue.pushRecent).not.toHaveBeenCalled();
  });

  it('persists and enqueues a new story, returning the broadcast payload', async () => {
    exec.mockResolvedValue(null);
    queue.enqueue.mockResolvedValue(3);
    stories.create.mockResolvedValue({});

    const out = await service.submit(97.3, payload);

    const storyId = (queue.enqueue.mock.calls[0] as [number, string])[1];
    expect(queue.enqueue).toHaveBeenCalledWith(97.3, storyId);
    expect(stories.create).toHaveBeenCalledWith(
      expect.objectContaining({
        clientRequestId: 'req-1',
        frequency: 97.3,
        content: 'hi',
        nickname: 'dj',
        queuePosition: 3,
      }),
    );
    expect(out.ack).toEqual({
      ok: true,
      data: { storyId, frequency: 97.3, queuePosition: 3, duplicate: false },
    });
    expect(out.submitted).toEqual({
      storyId,
      frequency: 97.3,
      nickname: 'dj',
      queueLength: 3,
      submittedAt: expect.any(String) as unknown,
    });
  });

  it('records the new story in the recent list after the insert, before returning', async () => {
    exec.mockResolvedValue(null);
    queue.enqueue.mockResolvedValue(3);
    stories.create.mockResolvedValue({});

    const out = await service.submit(97.3, payload);

    // Exactly the story:submitted payload the gateway broadcasts.
    expect(queue.pushRecent).toHaveBeenCalledTimes(1);
    expect(queue.pushRecent).toHaveBeenCalledWith(97.3, JSON.stringify(out.submitted));
    expect(queue.pushRecent.mock.invocationCallOrder[0]).toBeGreaterThan(
      stories.create.mock.invocationCallOrder[0],
    );
  });

  it('waits for the recent write before resolving', async () => {
    exec.mockResolvedValue(null);
    queue.enqueue.mockResolvedValue(1);
    stories.create.mockResolvedValue({});
    let releaseWrite!: () => void;
    queue.pushRecent.mockReturnValue(
      new Promise<void>((resolve) => {
        releaseWrite = resolve;
      }),
    );

    let settled = false;
    const pending = service.submit(97.3, payload).then((out) => {
      settled = true;
      return out;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(queue.pushRecent).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false);

    releaseWrite();
    await expect(pending).resolves.toMatchObject({ ack: { ok: true } });
  });

  it('still succeeds with one warning when the recent write fails', async () => {
    exec.mockResolvedValue(null);
    queue.enqueue.mockResolvedValue(3);
    stories.create.mockResolvedValue({});
    queue.pushRecent.mockRejectedValue(new Error('redis down'));
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    const out = await service.submit(97.3, payload);

    const storyId = (queue.enqueue.mock.calls[0] as [number, string])[1];
    expect(out.ack).toEqual({
      ok: true,
      data: { storyId, frequency: 97.3, queuePosition: 3, duplicate: false },
    });
    expect(out.submitted).toMatchObject({ storyId, queueLength: 3 });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(queue.remove).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('returns the stored result with duplicate: true and no broadcast on resubmit', async () => {
    exec.mockResolvedValue(storedDoc);

    // Even if the socket has since moved, the original frequency is returned.
    const out = await service.submit(101.1, payload);

    expect(out).toEqual({
      ack: {
        ok: true,
        data: {
          storyId: storedDoc._id.toHexString(),
          frequency: 97.3,
          queuePosition: 2,
          duplicate: true,
        },
      },
      submitted: null,
    });
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(stories.create).not.toHaveBeenCalled();
    expect(queue.pushRecent).not.toHaveBeenCalled();
  });

  it('rolls back the enqueue and returns the winner when a concurrent insert wins', async () => {
    exec.mockResolvedValueOnce(null).mockResolvedValueOnce(storedDoc);
    queue.enqueue.mockResolvedValue(5);
    stories.create.mockRejectedValue(Object.assign(new Error('E11000'), { code: 11000 }));

    const out = await service.submit(97.3, payload);

    const storyId = (queue.enqueue.mock.calls[0] as [number, string])[1];
    expect(queue.remove).toHaveBeenCalledWith(97.3, storyId);
    expect(out.ack).toMatchObject({ ok: true, data: { duplicate: true, queuePosition: 2 } });
    expect(out.submitted).toBeNull();
    expect(queue.pushRecent).not.toHaveBeenCalled();
  });

  it('rolls back the enqueue and rethrows on other insert errors', async () => {
    exec.mockResolvedValue(null);
    queue.enqueue.mockResolvedValue(1);
    stories.create.mockRejectedValue(new Error('mongo down'));

    await expect(service.submit(97.3, payload)).rejects.toThrow('mongo down');
    expect(queue.remove).toHaveBeenCalledTimes(1);
    expect(queue.pushRecent).not.toHaveBeenCalled();
  });
});

describe('StoryService on-air delivery', () => {
  const findByIdExec = jest.fn();
  const updateOneExec = jest.fn();
  const stories = {
    findById: jest.fn(),
    updateOne: jest.fn(),
  };
  const queue = {
    claimHead: jest.fn(),
    removeInFlight: jest.fn(),
    returnToQueueHead: jest.fn(),
    restoreInFlight: jest.fn(),
    scanInFlightKeys: jest.fn(),
    scanQueueKeys: jest.fn(),
    queueLength: jest.fn(),
  };
  let service: StoryService;
  let warn: jest.SpiedFunction<Logger['warn']>;

  const docFor = (overrides: Partial<Story> = {}): Story => ({
    clientRequestId: 'req-1',
    frequency: 97.3,
    content: 'hello',
    nickname: null,
    queuePosition: 1,
    submittedAt: new Date('2026-12-10T00:00:00.000Z'),
    airedAt: null,
    ...overrides,
  });
  // ObjectId hex created a minute ago: past the orphan grace window.
  const staleId = () =>
    Types.ObjectId.createFromTime(Math.floor(Date.now() / 1000) - 60).toHexString();
  const freshId = () => new Types.ObjectId().toHexString();

  beforeEach(async () => {
    jest.resetAllMocks();
    stories.findById.mockImplementation(() => ({ lean: () => ({ exec: findByIdExec }) }));
    stories.updateOne.mockImplementation(() => ({ exec: updateOneExec }));
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const moduleRef = await Test.createTestingModule({
      providers: [
        StoryService,
        { provide: getModelToken(Story.name), useValue: stories },
        { provide: StoryQueueService, useValue: queue },
      ],
    }).compile();
    service = moduleRef.get(StoryService);
  });

  afterEach(() => jest.restoreAllMocks());

  describe('claimNext', () => {
    it('returns the claimed story with the remaining queue length', async () => {
      const id = freshId();
      queue.claimHead.mockResolvedValueOnce(id);
      findByIdExec.mockResolvedValueOnce(docFor({ nickname: 'dj' }));
      queue.queueLength.mockResolvedValueOnce(2);

      await expect(service.claimNext(97.3)).resolves.toEqual({
        kind: 'story',
        story: {
          storyId: id,
          frequency: 97.3,
          nickname: 'dj',
          content: 'hello',
          submittedAt: '2026-12-10T00:00:00.000Z',
        },
        queueLength: 2,
      });
      expect(queue.claimHead).toHaveBeenCalledWith(97.3);
      expect(stories.findById).toHaveBeenCalledWith(id);
      expect(queue.removeInFlight).not.toHaveBeenCalled();
    });

    it('returns empty when the queue has nothing to claim', async () => {
      queue.claimHead.mockResolvedValueOnce(null);
      await expect(service.claimNext(97.3)).resolves.toEqual({ kind: 'empty' });
      expect(stories.findById).not.toHaveBeenCalled();
    });

    it('moves a recent orphan back to the queue head and returns pending', async () => {
      const id = freshId();
      queue.claimHead.mockResolvedValueOnce(id);
      findByIdExec.mockResolvedValueOnce(null);
      queue.returnToQueueHead.mockResolvedValueOnce(true);

      await expect(service.claimNext(97.3)).resolves.toEqual({
        kind: 'pending',
        retryAfterMs: PENDING_RETRY_AFTER_MS,
      });
      expect(queue.returnToQueueHead).toHaveBeenCalledWith(97.3, id);
      expect(queue.removeInFlight).not.toHaveBeenCalled();
      expect(queue.claimHead).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['not an ObjectId', () => 'not-an-id', undefined],
      ['a stale orphan', staleId, null],
      ['already aired', freshId, docFor({ airedAt: new Date('2026-12-10T00:01:00.000Z') })],
    ])('drops an id that is %s, warns, and claims the next head', async (_label, makeId, doc) => {
      const dropped = makeId();
      const next = freshId();
      queue.claimHead.mockResolvedValueOnce(dropped).mockResolvedValueOnce(next);
      if (doc !== undefined) findByIdExec.mockResolvedValueOnce(doc);
      findByIdExec.mockResolvedValueOnce(docFor());
      queue.queueLength.mockResolvedValueOnce(0);

      const out = await service.claimNext(97.3);

      expect(out).toMatchObject({ kind: 'story', story: { storyId: next }, queueLength: 0 });
      expect(queue.removeInFlight).toHaveBeenCalledTimes(1);
      expect(queue.removeInFlight).toHaveBeenCalledWith(97.3, dropped);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(dropped));
      expect(queue.returnToQueueHead).not.toHaveBeenCalled();
    });

    it('does not look up an invalid id in Mongo', async () => {
      queue.claimHead.mockResolvedValueOnce('bad').mockResolvedValueOnce(null);
      await expect(service.claimNext(97.3)).resolves.toEqual({ kind: 'empty' });
      expect(stories.findById).not.toHaveBeenCalled();
      expect(queue.removeInFlight).toHaveBeenCalledWith(97.3, 'bad');
    });

    it('drops several bad heads in a row before reaching an empty queue', async () => {
      queue.claimHead
        .mockResolvedValueOnce('bad-1')
        .mockResolvedValueOnce(staleId())
        .mockResolvedValueOnce(null);
      findByIdExec.mockResolvedValueOnce(null);

      await expect(service.claimNext(97.3)).resolves.toEqual({ kind: 'empty' });
      expect(queue.removeInFlight).toHaveBeenCalledTimes(2);
    });

    it('throws on a Mongo error and leaves the claimed id in flight for recover()', async () => {
      queue.claimHead.mockResolvedValueOnce(freshId());
      findByIdExec.mockRejectedValueOnce(new Error('mongo down'));

      await expect(service.claimNext(97.3)).rejects.toThrow('mongo down');
      // Neither removed from nor returned out of story:onair:<freq>.
      expect(queue.removeInFlight).not.toHaveBeenCalled();
      expect(queue.returnToQueueHead).not.toHaveBeenCalled();
    });

    it('throws on a Redis error during the claim', async () => {
      queue.claimHead.mockRejectedValueOnce(new Error('redis down'));
      await expect(service.claimNext(97.3)).rejects.toThrow('redis down');
      expect(stories.findById).not.toHaveBeenCalled();
    });

    it('throws when reading the queue length fails, leaving the id in flight', async () => {
      queue.claimHead.mockResolvedValueOnce(freshId());
      findByIdExec.mockResolvedValueOnce(docFor());
      queue.queueLength.mockRejectedValueOnce(new Error('redis down'));

      await expect(service.claimNext(97.3)).rejects.toThrow('redis down');
      expect(queue.removeInFlight).not.toHaveBeenCalled();
    });
  });

  describe('completeAir', () => {
    it('writes airedAt, then removes the id from the in-flight list', async () => {
      const id = freshId();
      updateOneExec.mockResolvedValueOnce({ matchedCount: 1 });
      queue.queueLength.mockResolvedValueOnce(4);

      await expect(service.completeAir(97.3, id)).resolves.toEqual({ queueLength: 4 });

      expect(stories.updateOne).toHaveBeenCalledWith(
        { _id: id, airedAt: null },
        { $set: { airedAt: expect.any(Date) as unknown } },
      );
      expect(queue.removeInFlight).toHaveBeenCalledWith(97.3, id);
      expect(updateOneExec.mock.invocationCallOrder[0]).toBeLessThan(
        queue.removeInFlight.mock.invocationCallOrder[0],
      );
    });

    it('still removes the id from the in-flight list when no document matched', async () => {
      const id = freshId();
      updateOneExec.mockResolvedValueOnce({ matchedCount: 0 });
      queue.queueLength.mockResolvedValueOnce(0);

      await expect(service.completeAir(97.3, id)).resolves.toEqual({ queueLength: 0 });
      expect(queue.removeInFlight).toHaveBeenCalledWith(97.3, id);
    });

    it('throws on a Mongo error without removing the id from the in-flight list', async () => {
      updateOneExec.mockRejectedValueOnce(new Error('mongo down'));
      await expect(service.completeAir(97.3, freshId())).rejects.toThrow('mongo down');
      expect(queue.removeInFlight).not.toHaveBeenCalled();
    });
  });

  describe('recover', () => {
    it('restores every in-flight list and returns frequencies with a non-empty queue', async () => {
      queue.scanInFlightKeys.mockResolvedValueOnce(['story:onair:97.3', 'story:onair:88.1']);
      queue.restoreInFlight.mockResolvedValueOnce(3).mockResolvedValueOnce(1);
      queue.queueLength.mockResolvedValueOnce(5).mockResolvedValueOnce(0);

      await expect(service.recover()).resolves.toEqual([97.3]);
      expect(queue.restoreInFlight).toHaveBeenNthCalledWith(1, 97.3);
      expect(queue.restoreInFlight).toHaveBeenNthCalledWith(2, 88.1);
      expect(queue.queueLength).toHaveBeenNthCalledWith(1, 97.3);
      expect(queue.queueLength).toHaveBeenNthCalledWith(2, 88.1);
    });

    it('skips keys that storyOnAirKey would not build, with a warning', async () => {
      queue.scanInFlightKeys.mockResolvedValueOnce(['story:onair:97.30', 'story:onair:100.0']);
      queue.restoreInFlight.mockResolvedValueOnce(1);
      queue.queueLength.mockResolvedValueOnce(1);

      await expect(service.recover()).resolves.toEqual([100]);
      expect(queue.restoreInFlight).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('story:onair:97.30'));
    });

    it('returns [] when nothing is in flight', async () => {
      queue.scanInFlightKeys.mockResolvedValueOnce([]);
      await expect(service.recover()).resolves.toEqual([]);
      expect(queue.restoreInFlight).not.toHaveBeenCalled();
    });

    it('throws Redis errors', async () => {
      queue.scanInFlightKeys.mockRejectedValueOnce(new Error('redis down'));
      await expect(service.recover()).rejects.toThrow('redis down');
    });
  });

  describe('listQueueLengths', () => {
    it('returns non-empty queues sorted by frequency, skipping keys storyQueueKey would not build', async () => {
      queue.scanQueueKeys.mockResolvedValueOnce([
        'story:queue:97.3',
        'story:queue:97.30',
        'story:queue:88.1',
        'story:queue:x',
        'story:queue:100.0',
      ]);
      const lengths: Record<number, number> = { 97.3: 2, 88.1: 1, 100: 0 };
      queue.queueLength.mockImplementation((frequency: number) =>
        Promise.resolve(lengths[frequency]),
      );

      await expect(service.listQueueLengths()).resolves.toEqual([
        { frequency: 88.1, queueLength: 1 },
        { frequency: 97.3, queueLength: 2 },
      ]);
      expect(queue.queueLength).toHaveBeenCalledTimes(3);
    });

    it('returns [] when there is no queue', async () => {
      queue.scanQueueKeys.mockResolvedValueOnce([]);
      await expect(service.listQueueLengths()).resolves.toEqual([]);
      expect(queue.queueLength).not.toHaveBeenCalled();
    });

    it('throws Redis errors', async () => {
      queue.scanQueueKeys.mockResolvedValueOnce(['story:queue:97.3']);
      queue.queueLength.mockRejectedValueOnce(new Error('redis down'));
      await expect(service.listQueueLengths()).rejects.toThrow('redis down');
    });
  });
});

describe('StoryService.getSnapshot', () => {
  const queue = { readSnapshot: jest.fn() };
  let service: StoryService;

  const entry = (storyId: string, queueLength: number) => ({
    storyId,
    frequency: 97.3,
    nickname: null,
    queueLength,
    submittedAt: `2026-12-10T00:00:0${queueLength}.000Z`,
  });

  beforeEach(async () => {
    queue.readSnapshot.mockReset();
    const moduleRef = await Test.createTestingModule({
      providers: [
        StoryService,
        { provide: getModelToken(Story.name), useValue: {} },
        { provide: StoryQueueService, useValue: queue },
      ],
    }).compile();
    service = moduleRef.get(StoryService);
  });

  it('returns the queue length and the parsed recent entries, newest first', async () => {
    queue.readSnapshot.mockResolvedValue({
      queueLength: 2,
      recent: [JSON.stringify(entry('s3', 3)), JSON.stringify(entry('s2', 2))],
    });

    await expect(service.getSnapshot(97.3)).resolves.toEqual({
      frequency: 97.3,
      queueLength: 2,
      recent: [entry('s3', 3), entry('s2', 2)],
    });
    expect(queue.readSnapshot).toHaveBeenCalledWith(97.3);
    expect(queue.readSnapshot).toHaveBeenCalledTimes(1);
  });

  it('returns 0 and [] when nothing was submitted', async () => {
    queue.readSnapshot.mockResolvedValue({ queueLength: 0, recent: [] });
    await expect(service.getSnapshot(100)).resolves.toEqual({
      frequency: 100,
      queueLength: 0,
      recent: [],
    });
  });

  it('skips entries that do not parse, keeping the order of the rest', async () => {
    queue.readSnapshot.mockResolvedValue({
      queueLength: 1,
      recent: [JSON.stringify(entry('s3', 3)), '{broken', JSON.stringify(entry('s1', 1))],
    });

    const snapshot = await service.getSnapshot(97.3);

    expect(snapshot.recent.map((e) => e.storyId)).toEqual(['s3', 's1']);
  });

  it('throws Redis errors to the caller', async () => {
    queue.readSnapshot.mockRejectedValue(new Error('redis down'));
    await expect(service.getSnapshot(97.3)).rejects.toThrow('redis down');
  });
});
