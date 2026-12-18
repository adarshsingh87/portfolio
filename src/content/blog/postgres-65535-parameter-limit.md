---
title: "Postgres's 65,535-parameter limit hit us at 3,000 rows"
description: 'A payroll run for 3,000 employees failed with error 08P01. One INSERT had passed the bind parameter limit. Why it happens, and the fix we chose.'
date: 2026-12-18
tags: [postgres, backend, performance]
---

If a bulk insert into Postgres fails with error `08P01` once the batch gets big, you have probably passed the bind parameter limit. One statement can carry at most 65,535 parameters. A multi-row `INSERT` uses one parameter per column per row, so the row count that breaks it is 65,535 divided by your column count. For us that was 22 columns, so 2,979 rows.

We found it in a load test for the HR and payroll system we are building at Smoketrees, before any customer did. Here is why the limit exists, why our tests missed it, and why we fixed it with the dullest option available.

## The limit lives in the wire protocol

When a client sends a parameterised query, it uses the extended query protocol. The Bind message carries the parameter values, and it states how many there are in a 16-bit field. So 65,535 is the ceiling for any one statement, whatever your driver or ORM does above it. Postgres answers anything past that with a protocol violation, which is what `08P01` means.

You rarely write 65,535 placeholders yourself. An ORM writes them for you. Give TypeORM an array of 3,000 objects and `repository.insert(rows)` builds one statement:

```sql
INSERT INTO payroll_run_employees (run_id, employee_id, status, ...)
VALUES ($1, $2, $3, ...), ($23, $24, $25, ...), ...
```

Every cell is a parameter. Our run row had 22 columns, so the statement grew by 22 parameters per employee. At 2,978 employees it held 65,516. At 2,979 it needed 65,538 and failed. The API returned a 500 and the run was never created.

## Our tests had a few dozen employees

The unit and integration tests for payroll were thorough. They covered statutory deductions, arrears, reversals and the approval flow. None of them had more than a few dozen employees, because a test with 3,000 employees is slow to set up and nobody writes one to check tax rules.

That is the whole lesson in one line. This bug has nothing to do with logic. It depends only on size, so only a test at real size could find it.

We had a target to meet before go-live: compute a monthly payroll for 5,000 employees in under 10 minutes. To measure it we built a load fixture. That meant one tenant with 5,000 employees across 24 locations, 12 months of attendance (about 18,30,000 day rows), 15,000 leave applications and six past payroll runs with 2,40,000 lines between them. Every employee gets their own encrypted PAN and bank account, so the encryption cost shows up in the numbers too.

The first run of the payroll benchmark failed at the first step, before computing anything.

## Three ways out

**Chunk the insert.** Split the rows into batches and send one `INSERT` per batch, inside the same transaction. That is a few lines of code, and it changes nothing about the data or the rollback behaviour.

**Pass arrays and `unnest` them.** Send one array per column instead of one value per cell, and let Postgres turn them back into rows:

```sql
INSERT INTO payroll_run_employees (run_id, employee_id, status)
SELECT * FROM unnest($1::uuid[], $2::uuid[], $3::text[])
```

The parameter count is now the column count, however many rows you send. It is the better design for very large batches. It also means leaving the ORM's insert for hand-written SQL, and keeping a cast list in step with the entity.

**Use `COPY`.** It is the fastest way to load rows into Postgres. It is also the furthest from how the rest of the service writes data, and it adds a separate path for audit and validation.

We chose chunking. The function is this:

```ts
const RUN_ROWS_PER_INSERT = 500

async function insertRunRows(manager: EntityManager, rows: RunRowInsert[]) {
  const repository = manager.getRepository(PayrollRunEmployee)
  for (let start = 0; start < rows.length; start += RUN_ROWS_PER_INSERT) {
    await repository.insert(rows.slice(start, start + RUN_ROWS_PER_INSERT))
  }
}
```

It runs inside the transaction that creates the run, so a failure halfway still rolls back every row.

## Why 500 and not 2,900

You could pick the largest chunk that fits, 65,535 divided by 22, and save a few round trips. I would not. That number is only correct for today's column count. Add four columns to the run row next quarter and 2,900 rows no longer fit, and the bug comes back at a size you no longer test.

At 500 rows a statement carries 11,000 parameters. The table would need 131 columns before 500 rows overflowed. The extra round trips are cheap next to the rest of the job. For 5,000 employees it means ten statements instead of two, against a compute step that takes minutes.

If you take one rule from this post, make it this one. Any code that builds one statement from a list of unknown length has a hidden size limit. Pick a chunk size well under it, and write down the arithmetic next to the constant.

## What 5,000 employees found besides

Once run creation worked, the same benchmark found two more problems that small tests never would.

The loss-of-pay attendance list made one policy lookup and one waiver lookup per employee. A page of 50 cost 276 queries. It now asks only for employees with no stored monthly summary, so a locked month costs 24 queries, and the p95 went from 385 ms to 40 ms. A test now checks that the query count is the same for one row and for three, so the per-row lookups can't quietly come back.

The payslip queue scanned every payroll line once per payslip, which is quadratic. We fixed it, then measured, and the queueing time did not move. The scan was not the slow part. We kept the change anyway, because quadratic code eventually meets a larger input.

The final numbers, all 5,000 employees in one run:

| Target                     | Limit  | Measured |
| -------------------------- | ------ | -------- |
| Compute a monthly payroll  | 10 min | 6.1 min  |
| Render 5,000 payslips      | 15 min | 5.6 min  |
| Export 50,000 rows to XLSX | 2 min  | 36.6 s   |
| Slowest list endpoint, p95 | 500 ms | 335 ms   |

One more thing the benchmark taught me. Our first pass computed 4,000 employees in 216 seconds, so we scaled it by 1.25 and expected about 270 seconds for 5,000. The real run took 363. Payroll compute did not grow in a straight line, and the extrapolation hid 90 seconds. If the target matters, measure at the target size.

## How to check your own code

Search for every place that inserts or updates a list in one call. In TypeORM that is `insert` or `upsert` with an array, and in Knex it is `insert` with an array. Check what your own ORM does with a long list, because some split it for you and some do not. For each one, ask how large the list can get in production, multiply by the column count, and compare it with 65,535. Then write a test that runs it at that size, because a load test is how you find bugs like this one.
