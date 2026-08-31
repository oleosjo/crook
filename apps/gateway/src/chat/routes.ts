import {
  controlTransferBodySchema,
  createConversationBodySchema,
  listConversationsQuerySchema,
  permissionBodySchema,
  promptBodySchema,
  questionAnswerBodySchema,
  renameConversationBodySchema,
} from '@crook/shared';
import { zValidator } from '@hono/zod-validator';
import { Hono } from 'hono';
import { type ChatRegistry, ChatRegistryError } from './registry.ts';

export function createChatRoutes(registry: ChatRegistry) {
  return new Hono()
    .get('/profiles', c => c.json(registry.listProfiles()))
    .get('/', zValidator('query', listConversationsQuerySchema), c => {
      const query = c.req.valid('query');
      return c.json(registry.list(query.root === '1'));
    })
    .post('/', zValidator('json', createConversationBodySchema), async c => {
      const { profile_id, cwd, title, model } = c.req.valid('json');
      try {
        const conversation = await registry.launch(profile_id, {
          cwd,
          ...(title ? { title } : {}),
          ...(model ? { model } : {}),
        });
        return c.json(conversation, 201);
      } catch (error) {
        return chatError(c, error);
      }
    })
    .get('/:id', async c => {
      try {
        return c.json(await registry.hydrate(c.req.param('id')));
      } catch (error) {
        return chatError(c, error);
      }
    })
    .get('/:id/diagnostics', c => {
      try {
        return c.json(registry.diagnostics(c.req.param('id')));
      } catch (error) {
        return chatError(c, error);
      }
    })
    .post('/:id/prompt', zValidator('json', promptBodySchema), async c => {
      const input = c.req.valid('json');
      try {
        const echoPartId = await registry.prompt(c.req.param('id'), input);
        return c.json({ ok: true as const, echo_part_id: echoPartId });
      } catch (error) {
        return chatError(c, error);
      }
    })
    .post('/:id/permission', zValidator('json', permissionBodySchema), async c => {
      const { permission_id, ...answer } = c.req.valid('json');
      try {
        await registry.answerPermission(c.req.param('id'), permission_id, answer);
        return c.json({ ok: true as const });
      } catch (error) {
        return chatError(c, error);
      }
    })
    .post('/:id/question', zValidator('json', questionAnswerBodySchema), async c => {
      const { question_id, answers } = c.req.valid('json');
      try {
        await registry.answerQuestion(c.req.param('id'), question_id, { answers });
        return c.json({ ok: true as const });
      } catch (error) {
        return chatError(c, error);
      }
    })
    .post('/:id/control', zValidator('json', controlTransferBodySchema), async c => {
      try {
        await registry.transferControl(c.req.param('id'), c.req.valid('json').target);
        return c.json({ ok: true as const });
      } catch (error) {
        return chatError(c, error);
      }
    })
    .post('/:id/pane', async c => {
      try {
        await registry.attachPane(c.req.param('id'));
        return c.json({ ok: true as const });
      } catch (error) {
        return chatError(c, error);
      }
    })
    .post('/:id/history', async c => {
      try {
        return c.json(await registry.loadEarlierHistory(c.req.param('id')));
      } catch (error) {
        return chatError(c, error);
      }
    })
    .post('/:id/interrupt', async c => {
      try {
        await registry.interrupt(c.req.param('id'));
        return c.json({ ok: true as const });
      } catch (error) {
        return chatError(c, error);
      }
    })
    .post('/:id/rename', zValidator('json', renameConversationBodySchema), async c => {
      try {
        await registry.rename(c.req.param('id'), c.req.valid('json').title);
        return c.json({ ok: true as const });
      } catch (error) {
        return chatError(c, error);
      }
    })
    .delete('/:id', async c => {
      try {
        await registry.close(c.req.param('id'));
        return c.json({ ok: true as const });
      } catch (error) {
        return chatError(c, error);
      }
    });
}

function chatError(c: Parameters<Parameters<Hono['onError']>[0]>[1], error: unknown) {
  if (!(error instanceof ChatRegistryError)) throw error;
  if (error.code === 'unsupported' && error.feature) {
    return c.json({ error: { code: error.code, feature: error.feature } }, error.status);
  }
  return c.json({ error: { code: error.code, message: error.message } }, error.status);
}
