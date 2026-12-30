/**
 * Personas: the assistant definitions an account owns.
 *
 * server/routes/<area>.ts convention
 * ----------------------------------
 * - One module per feature area, exporting a single `mount<Area>Routes(app, deps)`.
 * - The module registers its own routes on the app it is handed; it never
 *   imports app.ts, and app.ts never contains the route bodies.
 * - Dependencies arrive in a `deps` object, not through imports of mutable state.
 * - Paths and middleware order stay exactly as they were in app.ts. app.ts
 *   keeps one mount line per area, and that list is not edited for a feature.
 */
import type { Express, Request, Response } from 'express';
import type { PersonaInput, PersonaPublic } from '../../shared/types';

export interface PersonaRouteDeps {
  db: any;
  ah: (fn: any) => any;
  notFound: (message: string, code?: string, messageAr?: string) => Error;
  badRequest: (message: string, code?: string, messageAr?: string) => Error;
  HttpError: new (status: number, code: string, message: string, messageAr?: string) => Error;
  sanitizePersonaPayload: (body: any, partial: boolean) => Promise<Partial<PersonaInput>>;
}

export function mountPersonaRoutes(app: Express, deps: PersonaRouteDeps): void {
  const { db, notFound, badRequest, HttpError, sanitizePersonaPayload } = deps;
  // Typed locally so each handler's req/res are inferred here, not lost at the
  // deps boundary.
  const ah = (fn: (req: Request, res: Response) => unknown) => deps.ah(fn);
    // ---------------------------------------------------------------------------
    // Personas
    // ---------------------------------------------------------------------------

    // Personas belong to the account that made them. Only the owner's account
    // sees the custom ones; every other account gets the built-ins and nothing
    // else, so a stranger can never read - or export - someone else's prompt.
    const personasVisibleTo = async (req: Request): Promise<PersonaPublic[]> => {
      const all = (await db.listPersonas()) as PersonaPublic[];
      if (req.auth?.user?.isOwner) return all;
      return all.filter((p: PersonaPublic) => p.isBuiltin);
    };

    const assertPersonasOwner = (req: Request): void => {
      if (!req.auth?.user?.isOwner) {
        throw new HttpError(403, 'Personas belong to the owner of this site.', 'PERSONAS_OWNER_ONLY', 'الشخصيات بتاعة صاحب الموقع.');
      }
    };

    app.get('/api/personas', ah(async (req, res) => {
      res.json(await personasVisibleTo(req));
    }));

    app.get('/api/personas/export', ah(async (req, res) => {
      const all = await personasVisibleTo(req);
      if (typeof req.query.id === 'string' && req.query.id && !all.some((p: PersonaPublic) => p.id === req.query.id)) {
        throw notFound('Persona not found.', 'PERSONA_NOT_FOUND', 'الشخصية غير موجودة.');
      }
      const only = typeof req.query.id === 'string' && req.query.id ? all.filter((p: PersonaPublic) => p.id === req.query.id) : all;
      const payload = { format: 'ai-agent-studio-personas', version: 1, exportedAt: Date.now(), personas: only };
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="ai-agent-studio-personas.json"');
      res.send(JSON.stringify(payload, null, 2));
    }));

    app.post(
      '/api/personas',
      ah(async (req, res) => {
        assertPersonasOwner(req);
        const input = (await sanitizePersonaPayload(req.body, false)) as PersonaInput;
        const created = await db.createPersona(input);
        res.status(201).json(created);
      }),
    );

    app.post(
      '/api/personas/import',
      ah(async (req, res) => {
        const body = req.body;
        let list: any[] = [];
        if (Array.isArray(body)) list = body;
        else if (body && Array.isArray(body.personas)) list = body.personas;
        else if (body && typeof body === 'object' && body.name !== undefined) list = [body];
        if (!list.length) throw badRequest('No personas found to import. Provide a personas export JSON.', 'INVALID_IMPORT', 'لا توجد شخصيات للاستيراد.');
        if (list.length > 100) throw badRequest('Too many personas to import (max 100).', 'IMPORT_TOO_LARGE');
        const created: PersonaPublic[] = [];
        const errors: string[] = [];
        for (const item of list) {
          try {
            const input = (await sanitizePersonaPayload(item, false)) as PersonaInput;
            created.push(await db.createPersona(input));
          } catch (err) {
            const msg = err instanceof Error ? err.message : 'Invalid persona';
            if (errors.length < 10) errors.push(`${typeof item?.name === 'string' ? item.name : 'persona'}: ${msg}`);
          }
        }
        if (!created.length) throw badRequest(`No valid personas found. ${errors.join('; ')}`, 'INVALID_IMPORT', 'لم يتم العثور على شخصيات صالحة.');
        res.status(201).json({ ok: true, created, errors });
      }),
    );

    app.post(
      '/api/personas/:id/duplicate',
      ah(async (req, res) => {
        const src = await db.getPersona(req.params.id);
        if (!src) throw notFound('Persona not found.', 'PERSONA_NOT_FOUND', 'الشخصية غير موجودة.');
        const name = `${src.name} (copy)`.slice(0, 80);
        const created = await db.createPersona({
          name,
          avatar: src.avatar,
          description: src.description,
          systemPrompt: src.systemPrompt,
          defaultProviderId: src.defaultProviderId,
          defaultModelId: src.defaultModelId,
          temperature: src.temperature,
          enabledSkills: [...src.enabledSkills],
          toolPermissions: { ...src.toolPermissions },
          language: src.language,
        });
        res.status(201).json(created);
      }),
    );

    app.patch(
      '/api/personas/:id',
      ah(async (req, res) => {
        assertPersonasOwner(req);
        const existing = await db.getPersona(req.params.id);
        if (!existing) throw notFound('Persona not found.', 'PERSONA_NOT_FOUND', 'الشخصية غير موجودة.');
        const patch = await sanitizePersonaPayload(req.body, true);
        const updated = await db.updatePersona(req.params.id, patch);
        // Record that a human edited this persona. Built-in text is refreshed by
        // the seed on deploy, and this marker is what stops that refresh from
        // throwing away an edit made in the UI.
        await db.setSetting(`persona_user_edited:${req.params.id}`, String(Date.now()));
        res.json(updated);
      }),
    );

    app.delete(
      '/api/personas/:id',
      ah(async (req, res) => {
        assertPersonasOwner(req);
        const existing = await db.getPersona(req.params.id);
        if (!existing) throw notFound('Persona not found.', 'PERSONA_NOT_FOUND', 'الشخصية غير موجودة.');
        if (existing.isBuiltin) {
          throw badRequest('Built-in personas cannot be deleted. Duplicate one and edit the copy instead.', 'BUILTIN_PERSONA', 'لا يمكن حذف الشخصيات المدمجة. انسخها وعدّل النسخة بدلاً من ذلك.');
        }
        await db.deletePersona(req.params.id);
        res.json({ ok: true });
      }),
    );

}
