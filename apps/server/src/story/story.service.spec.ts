import { Logger } from '@nestjs/common';
import { getModelToken } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import { StoryErrorCode } from '@frequency/contracts';
import { Types } from 'mongoose';
import { StoryQueueService } from './story-queue.service';
import { Story } from './story.schema';
import { StoryService } from './story.service';

describe('StoryService.submit', () => {
  const exec = jest.fn();
  const stories = {
    findOne: jest.fn(() => ({ lean: () => ({ exec }) })),
    create: jest.fn(),
  };
  const queue = { enqueue: jest.fn(), remove: jest.fn() };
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
  });

  it('rolls back the enqueue and rethrows on other insert errors', async () => {
    exec.mockResolvedValue(null);
    queue.enqueue.mockResolvedValue(1);
    stories.create.mockRejectedValue(new Error('mongo down'));

    await expect(service.submit(97.3, payload)).rejects.toThrow('mongo down');
    expect(queue.remove).toHaveBeenCalledTimes(1);
  });
});

describe('StoryService.takeNext', () => {
  const exec = jest.fn();
  const stories = { findById: jest.fn(() => ({ lean: () => ({ exec }) })) };
  const queue = { popFront: jest.fn() };
  let service: StoryService;
  let warn: jest.SpyInstance;

  const idA = new Types.ObjectId().toHexString();
  const idB = new Types.ObjectId().toHexString();
  const docB = {
    frequency: 97.3,
    content: 'on air',
    nickname: 'dj',
    submittedAt: new Date('2026-12-10T00:00:00.000Z'),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    exec.mockReset();
    queue.popFront.mockReset();
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const moduleRef = await Test.createTestingModule({
      providers: [
        StoryService,
        { provide: getModelToken(Story.name), useValue: stories },
        { provide: StoryQueueService, useValue: queue },
      ],
    }).compile();
    service = moduleRef.get(StoryService);
  });

  afterEach(() => warn.mockRestore());

  it('returns null without touching Mongo when the queue is empty', async () => {
    queue.popFront.mockResolvedValue(null);

    await expect(service.takeNext(97.3)).resolves.toBeNull();
    expect(queue.popFront).toHaveBeenCalledWith(97.3);
    expect(stories.findById).not.toHaveBeenCalled();
  });

  it('skips an id without a document and returns the next story', async () => {
    queue.popFront.mockResolvedValueOnce(idA).mockResolvedValueOnce(idB);
    exec.mockResolvedValueOnce(null).mockResolvedValueOnce(docB);

    await expect(service.takeNext(97.3)).resolves.toEqual({
      storyId: idB,
      frequency: 97.3,
      nickname: 'dj',
      content: 'on air',
      submittedAt: '2026-12-10T00:00:00.000Z',
    });
    expect(stories.findById.mock.calls).toEqual([[idA], [idB]]);
    expect(queue.popFront).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(idA));
  });

  it('returns null when every queued id is missing from Mongo', async () => {
    queue.popFront
      .mockResolvedValueOnce(idA)
      .mockResolvedValueOnce(idB)
      .mockResolvedValueOnce(null);
    exec.mockResolvedValue(null);

    await expect(service.takeNext(97.3)).resolves.toBeNull();
    expect(queue.popFront).toHaveBeenCalledTimes(3);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('drops a malformed id without querying Mongo', async () => {
    queue.popFront.mockResolvedValueOnce('not-an-object-id').mockResolvedValueOnce(null);

    await expect(service.takeNext(97.3)).resolves.toBeNull();
    expect(stories.findById).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('throws when Mongo fails after the pop (the story is lost: at-most-once)', async () => {
    queue.popFront.mockResolvedValueOnce(idA);
    exec.mockRejectedValue(new Error('mongo down'));

    await expect(service.takeNext(97.3)).rejects.toThrow('mongo down');
  });
});
