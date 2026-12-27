import { createRemoteJWKSet, jwtVerify } from 'jose';

interface TaskRow {
  id: string;
  title: string;
  completed: number;
  due_date: string | null;
  created_at: string;
  completed_at: string | null;
}

interface Task {
  id: string;
  title: string;
  completed: boolean;
  due_date: string | null;
  created_at: string;
  completed_at: string | null;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_TITLE_LEN = 300;

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'private, no-store',
    },
  });
}

function toTask(row: TaskRow): Task {
  return {
    id: row.id,
    title: row.title,
    completed: row.completed === 1,
    due_date: row.due_date,
    created_at: row.created_at,
    completed_at: row.completed_at,
  };
}

async function verifyAccess(request: Request, env: Env): Promise<boolean> {
  const url = new URL(request.url);
  const devBypass = (env as Env & { DEV_BYPASS_AUTH?: string }).DEV_BYPASS_AUTH;
  if (
    devBypass === 'true' &&
    (url.hostname === 'localhost' || url.hostname === '127.0.0.1')
  ) {
    return true;
  }

  const token = request.headers.get('cf-access-jwt-assertion');
  if (!token || !env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) {
    return false;
  }

  try {
    const jwks = createRemoteJWKSet(
      new URL('/cdn-cgi/access/certs', env.ACCESS_TEAM_DOMAIN)
    );
    await jwtVerify(token, jwks, {
      issuer: env.ACCESS_TEAM_DOMAIN,
      audience: env.ACCESS_AUD,
    });
    return true;
  } catch {
    return false;
  }
}

function parseDueDate(value: unknown): { ok: true; value: string | null } | { ok: false } {
  if (value === null || value === undefined || value === '') {
    return { ok: true, value: null };
  }
  if (typeof value !== 'string' || !DATE_RE.test(value)) {
    return { ok: false };
  }
  return { ok: true, value };
}

async function handleTasksApi(request: Request, env: Env, url: URL): Promise<Response> {
  const subpath = url.pathname.slice('/admin/api/tasks'.length);

  // Collection endpoints: /admin/api/tasks or /admin/api/tasks/
  if (subpath === '' || subpath === '/') {
    if (request.method === 'GET') {
      const { results } = await env.DB.prepare(
        `SELECT id, title, completed, due_date, created_at, completed_at
         FROM tasks
         ORDER BY
           completed ASC,
           CASE WHEN completed = 0 AND due_date IS NOT NULL THEN 0 ELSE 1 END ASC,
           CASE WHEN completed = 0 THEN due_date END ASC,
           CASE WHEN completed = 0 THEN created_at END DESC,
           completed_at DESC`
      ).all<TaskRow>();

      return json({ tasks: results.map(toTask) });
    }

    if (request.method === 'POST') {
      let body: Record<string, unknown>;
      try {
        body = (await request.json()) as Record<string, unknown>;
      } catch {
        return json({ error: 'Invalid JSON body' }, 400);
      }

      const rawTitle = typeof body.title === 'string' ? body.title.trim() : '';
      if (!rawTitle || rawTitle.length > MAX_TITLE_LEN) {
        return json(
          { error: `Title must be between 1 and ${MAX_TITLE_LEN} characters` },
          400
        );
      }

      const parsedDue = parseDueDate(body.due_date);
      if (!parsedDue.ok) {
        return json({ error: 'due_date must be YYYY-MM-DD or null' }, 400);
      }

      const id = crypto.randomUUID();
      const now = new Date().toISOString();

      await env.DB.prepare(
        `INSERT INTO tasks (id, title, completed, due_date, created_at, completed_at)
         VALUES (?, ?, 0, ?, ?, NULL)`
      )
        .bind(id, rawTitle, parsedDue.value, now)
        .run();

      const task: Task = {
        id,
        title: rawTitle,
        completed: false,
        due_date: parsedDue.value,
        created_at: now,
        completed_at: null,
      };
      return json({ task }, 201);
    }

    if (request.method === 'DELETE' && url.searchParams.get('completed') === 'true') {
      const result = await env.DB.prepare(
        `DELETE FROM tasks WHERE completed = 1`
      ).run();
      return json({ deletedCount: result.meta.changes ?? 0 });
    }

    return json({ error: 'Method not allowed' }, 405);
  }

  // Item endpoints: /admin/api/tasks/:id
  const match = subpath.match(/^\/([a-zA-Z0-9-]+)$/);
  if (!match) {
    return json({ error: 'Not found' }, 404);
  }
  const id = match[1];

  if (request.method === 'PATCH') {
    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return json({ error: 'Invalid JSON body' }, 400);
    }

    const existing = await env.DB.prepare(
      `SELECT id, title, completed, due_date, created_at, completed_at
       FROM tasks WHERE id = ?`
    )
      .bind(id)
      .first<TaskRow>();

    if (!existing) {
      return json({ error: 'Task not found' }, 404);
    }

    let nextTitle = existing.title;
    if ('title' in body) {
      const trimmed = typeof body.title === 'string' ? body.title.trim() : '';
      if (!trimmed || trimmed.length > MAX_TITLE_LEN) {
        return json(
          { error: `Title must be between 1 and ${MAX_TITLE_LEN} characters` },
          400
        );
      }
      nextTitle = trimmed;
    }

    let nextDueDate = existing.due_date;
    if ('due_date' in body) {
      const parsedDue = parseDueDate(body.due_date);
      if (!parsedDue.ok) {
        return json({ error: 'due_date must be YYYY-MM-DD or null' }, 400);
      }
      nextDueDate = parsedDue.value;
    }

    let nextCompleted = existing.completed;
    let nextCompletedAt = existing.completed_at;
    if ('completed' in body) {
      if (typeof body.completed !== 'boolean') {
        return json({ error: 'completed must be a boolean' }, 400);
      }
      nextCompleted = body.completed ? 1 : 0;
      nextCompletedAt = body.completed ? new Date().toISOString() : null;
    }

    await env.DB.prepare(
      `UPDATE tasks
       SET title = ?, completed = ?, due_date = ?, completed_at = ?
       WHERE id = ?`
    )
      .bind(nextTitle, nextCompleted, nextDueDate, nextCompletedAt, id)
      .run();

    return json({
      task: toTask({
        id,
        title: nextTitle,
        completed: nextCompleted,
        due_date: nextDueDate,
        created_at: existing.created_at,
        completed_at: nextCompletedAt,
      }),
    });
  }

  if (request.method === 'DELETE') {
    const result = await env.DB.prepare(`DELETE FROM tasks WHERE id = ?`)
      .bind(id)
      .run();
    if (!result.meta.changes) {
      return json({ error: 'Task not found' }, 404);
    }
    return json({ deleted: true, id });
  }

  return json({ error: 'Method not allowed' }, 405);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname.startsWith('/admin/api/')) {
      const authorized = await verifyAccess(request, env);
      if (!authorized) {
        return json({ error: 'Unauthorized' }, 401);
      }

      if (
        url.pathname === '/admin/api/tasks' ||
        url.pathname.startsWith('/admin/api/tasks/')
      ) {
        return handleTasksApi(request, env, url);
      }

      return json({ error: 'Not found' }, 404);
    }

    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
