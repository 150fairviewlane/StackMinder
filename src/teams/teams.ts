// Team workspaces: create a team, invite people by email, share projects.
// All reads and writes run as the signed-in person, so the database's
// row-level security decides what they may see and change.

import crypto from 'node:crypto';
import type { Tx } from '../db.js';
import { config } from '../config.js';

export class TeamError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export interface Team {
  id: string;
  name: string;
  owner_id: string;
  plan: 'none' | 'team';
  seats: number;
  subscription_status: string | null;
  current_period_end: string | null;
  role: 'owner' | 'admin' | 'member';
}

export async function listTeams(tx: Tx): Promise<Team[]> {
  return (
    await tx.query(
      `select t.id, t.name, t.owner_id, t.plan, t.seats, t.subscription_status, t.current_period_end, m.role
         from teams t join team_members m on m.team_id = t.id and m.user_id = auth.uid()
        order by t.created_at`,
    )
  ).rows;
}

export async function getTeam(tx: Tx, teamId: string): Promise<Team> {
  const t = (await listTeams(tx)).find((x) => x.id === teamId);
  if (!t) throw new TeamError(404, 'Team not found.');
  return t;
}

export async function createTeam(tx: Tx, userId: string, name: string): Promise<Team> {
  const owned = (await tx.query(`select count(*)::int as n from teams where owner_id = $1`, [userId])).rows[0].n;
  if (owned >= 3) throw new TeamError(409, 'You can own up to 3 teams.');
  const t = (await tx.query(`insert into teams (name, owner_id) values ($1, $2) returning id`, [name.trim(), userId])).rows[0];
  await tx.query(`insert into team_members (team_id, user_id, role) values ($1, $2, 'owner')`, [t.id, userId]);
  return getTeam(tx, t.id);
}

export async function teamMembers(tx: Tx, teamId: string) {
  return (await tx.query(`select * from team_member_list($1)`, [teamId])).rows as {
    user_id: string;
    email: string | null;
    display_name: string | null;
    role: string;
    joined_at: string;
  }[];
}

export async function pendingInvites(tx: Tx, teamId: string) {
  return (
    await tx.query(
      `select id, email, role, created_at, expires_at from team_invites
        where team_id = $1 and accepted_at is null and expires_at > now() order by created_at`,
      [teamId],
    )
  ).rows;
}

export const hashInviteToken = (token: string) => crypto.createHash('sha256').update(token).digest('hex');

/**
 * Invite someone by email. Seats: members plus open invites can never be more
 * than the seats the team pays for (a team without the Team plan has 1 seat,
 * its owner).
 */
export async function inviteMember(tx: Tx, userId: string, teamId: string, email: string, role: 'admin' | 'member') {
  const team = await getTeam(tx, teamId);
  if (team.role === 'member') throw new TeamError(403, 'Only team owners and admins can invite people.');
  const used =
    (await tx.query(`select count(*)::int as n from team_members where team_id = $1`, [teamId])).rows[0].n +
    (await pendingInvites(tx, teamId)).length;
  if (used >= team.seats) {
    throw new TeamError(
      402,
      team.plan === 'team'
        ? `All ${team.seats} seats are taken. Add seats under Billing to invite more people.`
        : 'Inviting people needs the Team plan ($15 per person per month). Start it under Billing.',
    );
  }
  const clean = email.trim().toLowerCase();
  const already = (await teamMembers(tx, teamId)).some((m) => m.email?.toLowerCase() === clean);
  if (already) throw new TeamError(409, 'That person is already in the team.');
  const token = crypto.randomBytes(24).toString('base64url');
  // Re-inviting the same email replaces the old (unused) invite.
  await tx.query(`delete from team_invites where team_id = $1 and lower(email) = $2 and accepted_at is null`, [teamId, clean]);
  const inv = (
    await tx.query(
      `insert into team_invites (team_id, email, role, token_hash, invited_by) values ($1, $2, $3, $4, $5)
       returning id, email, role, expires_at`,
      [teamId, clean, role, hashInviteToken(token), userId],
    )
  ).rows[0];
  return { invite: inv, url: `${config.appUrl}/#/join?token=${token}`, team };
}

const JOIN_ERRORS: Record<string, [number, string]> = {
  invite_not_found: [404, 'This invite link is not valid. Ask for a new one.'],
  invite_used: [409, 'This invite has already been used.'],
  invite_expired: [410, 'This invite has expired. Ask for a new one.'],
  invite_wrong_email: [403, 'This invite was sent to a different email address. Sign in with that address to accept it.'],
  team_full: [402, 'The team has no free seats. Ask the team owner to add a seat.'],
};

export async function acceptInvite(tx: Tx, token: string): Promise<Team> {
  try {
    await tx.query('savepoint accept');
    const id = (await tx.query(`select accept_team_invite($1) as id`, [hashInviteToken(token)])).rows[0].id;
    return getTeam(tx, id);
  } catch (err) {
    await tx.query('rollback to savepoint accept');
    const key = Object.keys(JOIN_ERRORS).find((k) => (err as Error).message?.includes(k));
    if (key) throw new TeamError(...JOIN_ERRORS[key]!);
    throw err;
  }
}

export async function setMemberRole(tx: Tx, teamId: string, memberId: string, role: 'admin' | 'member') {
  const team = await getTeam(tx, teamId);
  if (team.role !== 'owner') throw new TeamError(403, 'Only the team owner can change roles.');
  const r = await tx.query(`update team_members set role = $3 where team_id = $1 and user_id = $2 and role <> 'owner'`, [teamId, memberId, role]);
  if (!r.rowCount) throw new TeamError(404, 'Member not found.');
}

/** Remove someone (owner/admin), or leave the team yourself. Owners cannot leave; they delete the team. */
export async function removeMember(tx: Tx, userId: string, teamId: string, memberId: string) {
  const team = await getTeam(tx, teamId);
  if (memberId === userId && team.role === 'owner') throw new TeamError(409, 'The owner cannot leave. Delete the team instead.');
  if (memberId !== userId && team.role === 'member') throw new TeamError(403, 'Only team owners and admins can remove people.');
  const r = await tx.query(`delete from team_members where team_id = $1 and user_id = $2 and role <> 'owner'`, [teamId, memberId]);
  if (!r.rowCount) throw new TeamError(404, 'Member not found.');
}

export async function deleteTeam(tx: Tx, teamId: string) {
  const team = await getTeam(tx, teamId);
  if (team.role !== 'owner') throw new TeamError(403, 'Only the team owner can delete the team.');
  if (team.plan === 'team' && team.subscription_status !== 'canceled') {
    throw new TeamError(409, 'Cancel the Team plan under Billing first.');
  }
  // Shared projects go back to the people who created them (foreign key: set null).
  await tx.query(`delete from teams where id = $1`, [teamId]);
}
