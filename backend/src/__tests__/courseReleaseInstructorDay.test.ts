import { describe, it, expect, vi, beforeEach } from 'vitest';

// Owner 2026-11-01: cancelling or rescheduling one class used to delete every class
// the instructor had that day (found while looking at two test classes on staging).
const { connQuery } = vi.hoisted(() => ({ connQuery: vi.fn() }));
vi.mock('../config/database.js', () => ({
  getPool: () => ({
    getConnection: async () => ({
      beginTransaction: vi.fn(), commit: vi.fn(), rollback: vi.fn(), release: vi.fn(), query: connQuery,
    }),
    query: vi.fn().mockResolvedValue([[]]),
  }),
}));
vi.mock('../config/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../config/env.js', () => ({ env: { FRONTEND_URL: 'https://stage.example' } }));
vi.mock('../services/EmailService.js', () => ({ emailService: new Proxy({}, { get: () => vi.fn().mockResolvedValue(true) }) }));

import { CourseService } from '../services/CourseService.js';
import type { CourseRequestRepository } from '../repositories/CourseRequestRepository.js';
import type { CourseStudentRepository } from '../repositories/CourseStudentRepository.js';
import type { UserRepository } from '../repositories/UserRepository.js';

const COURSE = {
  id: 18, status: 'confirmed', instructor_id: 4, organization_id: 1, course_type_id: 1, location: '300 Front St W',
  scheduled_date: new Date('2026-10-31T00:00:00Z'), confirmed_date: new Date('2026-10-31T00:00:00Z'),
  confirmed_start_time: '11:00:00', confirmed_end_time: '13:00:00',
};

function service() {
  const courseRepo = { findById: vi.fn().mockResolvedValue({ id: 18 }) } as unknown as CourseRequestRepository;
  return new CourseService(courseRepo, {} as CourseStudentRepository, {} as UserRepository);
}
const sqls = () => connQuery.mock.calls.map((c) => String(c[0]));
const deletes = () => connQuery.mock.calls.filter((c) => /DELETE FROM classes/.test(String(c[0])));
const restoredAvailability = () => sqls().some((q) => /INSERT INTO instructor_availability/.test(q) && /'available'/.test(q));

function db(classesLeftThatDay: number) {
  connQuery.mockImplementation(async (sql: string) => {
    if (/FROM course_requests WHERE id/.test(sql)) return [[COURSE]];
    if (/SELECT id FROM course_requests\s+WHERE instructor_id/.test(sql)) return [Array.from({ length: classesLeftThatDay }, (_, i) => ({ id: i + 1 }))];
    return [[]];
  });
}

describe('releasing an instructor when a course is cancelled or moved', () => {
  beforeEach(() => vi.clearAllMocks());

  it('cancel removes only that course\'s class, not the instructor\'s whole day', async () => {
    db(1); // the 3-5 class is still there
    await service().cancel(18, 'Venue closed');

    expect(deletes()).toHaveLength(1);
    const [sql, params] = deletes()[0];
    expect(sql).toMatch(/LIMIT 1/);
    expect(params).toEqual([4, '2026-10-31', 1, 1, '300 Front St W', '11:00:00']);
  });

  it('keeps the day unavailable while the instructor still has another class on it', async () => {
    db(1);
    await service().cancel(18, 'Venue closed');
    expect(restoredAvailability()).toBe(false);
  });

  it('gives the day back as available once nothing else is booked', async () => {
    db(0);
    await service().cancel(18, 'Venue closed');
    expect(restoredAvailability()).toBe(true);
  });

  it('moving a class within the same day replaces it: old class out, new class in, then the day is taken again', async () => {
    db(0);
    await service().reschedule({ courseId: 18, scheduledDate: '2026-10-31', startTime: '15:00', endTime: '17:00' });

    const order = sqls().filter((q) => /DELETE FROM classes|INSERT INTO classes|DELETE FROM instructor_availability/.test(q))
      .map((q) => q.match(/DELETE FROM classes|INSERT INTO classes|DELETE FROM instructor_availability/)![0]);
    expect(order).toEqual(['DELETE FROM classes', 'INSERT INTO classes', 'DELETE FROM instructor_availability']);
  });

  it('reschedule to another day also removes just the one old class', async () => {
    db(1);
    await service().reschedule({ courseId: 18, scheduledDate: '2026-11-04', startTime: '09:00', endTime: '11:00' });

    const old = deletes().filter((c) => (c[1] as unknown[])[1] === '2026-10-31');
    expect(old).toHaveLength(1);
    expect(String(old[0][0])).toMatch(/LIMIT 1/);
    expect(restoredAvailability()).toBe(false);
  });
});
