import type { Db } from '../db/pool.js';
import { one } from '../db/pool.js';
import { conflict } from '../lib/errors.js';

export interface BranchInput {
  name: string;
  code?: string | null;
  address?: string | null;
  defaultMinStaff: number;
  expectedHeadcount?: number | null;
}

/** Creates a branch and fills its 7 x 4 staffing grid with the default minimum. */
export async function createBranch(client: Db, b: BranchInput, actorId: string | null): Promise<string> {
  const dup = await one(client, 'SELECT 1 FROM branches WHERE lower(name) = lower($1)', [b.name]);
  if (dup) throw conflict(`A branch named "${b.name}" already exists.`);
  const row = await one<{ id: string }>(
    client,
    `INSERT INTO branches (name, code, address, default_min_staff, expected_headcount) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [b.name.trim(), b.code ?? null, b.address ?? null, b.defaultMinStaff, b.expectedHeadcount ?? null],
  );
  await client.query(
    `INSERT INTO staffing_requirements (branch_id, weekday, shift_slot, min_staff, updated_by)
     SELECT $1, wd, st.slot, $2, $3 FROM generate_series(1, 7) AS wd CROSS JOIN shift_templates st`,
    [row!.id, b.defaultMinStaff, actorId],
  );
  return row!.id;
}
