import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import { redisConnectionOptions } from '@aiops/config';
import { investigationChannel, type InvestigationEvent } from '@aiops/shared-types';
import { Redis } from 'ioredis';
import { env } from './config.js';

type Listener = (event: InvestigationEvent) => void;

@Injectable()
export class EventsService implements OnModuleDestroy {
  private redis: Redis | null = null;
  private readonly listeners = new Map<string, Set<Listener>>();

  private subscriber() {
    if (!this.redis) {
      const { host, port, password } = redisConnectionOptions(env.REDIS_URL);

      this.redis = new Redis({ host, port, password });
      this.redis.on('message', (channel: string, message: string) => {
        const listeners = this.listeners.get(channel);

        if (!listeners) return;

        try {
          const event = JSON.parse(message) as InvestigationEvent;

          for (const listener of listeners) listener(event);
        } catch {}
      });
    }

    return this.redis;
  }

  async subscribe(investigationId: string, listener: Listener): Promise<() => Promise<void>> {
    const channel = investigationChannel(investigationId);
    const redis = this.subscriber();
    let listeners = this.listeners.get(channel);

    if (!listeners) {
      listeners = new Set();
      this.listeners.set(channel, listeners);
      await redis.subscribe(channel);
    }

    listeners.add(listener);
    const channelListeners = listeners;

    return async () => {
      channelListeners.delete(listener);

      if (channelListeners.size === 0) {
        this.listeners.delete(channel);
        await redis.unsubscribe(channel).catch(() => undefined);
      }
    };
  }

  async onModuleDestroy() {
    this.redis?.disconnect();
  }
}
