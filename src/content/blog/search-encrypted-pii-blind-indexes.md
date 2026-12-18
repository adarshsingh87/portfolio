---
title: 'Searching encrypted personal data with blind indexes'
description: 'How to encrypt PAN and bank numbers in Postgres and still find a row by exact value. Blind indexes, key rotation, Aadhaar, and one write-path trap.'
date: 2026-12-25
tags: [security, postgres, encryption]
---

How do you look up a row by a value you have encrypted? You store a second column next to the ciphertext, a keyed hash of the value called a blind index, and you search on that. The hash is the same every time for the same input, so an exact-match lookup works. It uses a secret key, so someone who reads the database can't compute the hash of a guessed PAN and compare.

We built this for the HR and payroll system we are building at Smoketrees, where PAN numbers, bank accounts, salaries and harassment complaints all sit in Postgres. Here is the design, what it gave up, and a trap we found on another service that is easy to build by accident.

## Disk encryption does not cover this

Every managed database encrypts its disks. That protects you from someone walking off with a drive. It does nothing about someone who can run a query, whether that is a leaked read replica credential, a support engineer with production access, or a backup restored somewhere it should not be. Under India's DPDP Act, PAN and bank details are exactly the data you do not want readable in that case.

So the app encrypts these fields itself before they reach Postgres. The database only ever stores ciphertext.

## Envelope encryption, one key per tenant

The scheme is AES-256-GCM with envelope encryption. Each tenant has its own data key. KMS wraps those data keys, and the database stores only the wrapped copies. The app asks KMS to unwrap a tenant's key when it needs it, so a plaintext key never touches the database.

An encrypted value is a short string:

```
enc:v1:<key version>:<nonce || ciphertext || tag, base64url>
```

The key version lets a rotation run while old values are still being read. The detail I like most is the additional authenticated data. GCM lets you bind extra bytes into the authentication tag without encrypting them, and we bind `enc:v1:<key version>:<tenant id>`. Copy a ciphertext from one tenant's row into another's, and decryption fails authentication, even though both are valid ciphertexts. Editing the header fails the same way.

In the code, all of this hides behind a TypeORM column transformer. An entity marks a column as `encrypted('string')`, and reads and writes go through it. Nobody calls the cipher directly.

## The blind index

Encryption with a random nonce means the same PAN encrypts to a different string every time. That is correct, and it also means `WHERE pan = $1` can never match. So next to each searchable encrypted column there is an index column, computed like this:

1. **Normalise the value.** Unicode NFKC, strip spaces and hyphens, upper-case. ` abcpe1234f` and `ABCPE1234F` must give the same index, or a lookup misses a match because of how someone typed it.
2. **Derive a key per purpose.** HKDF from the lookup key, with the purpose (`pan`, `bank_account`, `aadhaar`) in the info string. A PAN and a bank account with the same characters never get the same index.
3. **HMAC-SHA256 the normalised value** with that key, and store `v1:<64 hex characters>`.

A lookup computes the same thing from the search input and queries the index column. Postgres can put an ordinary B-tree index on it.

What you give up is everything except exact match. No `LIKE`, no prefix search, no ranges, no sorting by the real value. For PAN and bank numbers that is fine, because nobody searches for "PANs starting with ABC". For a field people search by fragments, such as a name, it would not be.

## One lookup key for every tenant

The data keys are per tenant. The lookup key is not. There is one platform-wide lookup key, also wrapped by KMS, so the same PAN gives the same index in every tenant. We need that to spot the same person across companies on the platform.

That choice has a cost I want to state plainly. With per-tenant keys, deleting a tenant's data key makes all its ciphertext unreadable, which is a clean way to erase a tenant. Blind indexes under a shared key survive that. So erasing a tenant has to delete its index columns explicitly. Destroying its key is not enough.

## Rotating a key you hashed with

Rotating an encryption key is straightforward. Decrypt with the old version, encrypt with the new one. Rotating a hashing key is harder, because you need the original value to hash it again, and for one field we never keep it.

That field is Aadhaar. We store only its last four digits and a keyed hash for finding duplicates. A plain salted hash would not be enough here. There are only about 10^11 valid Aadhaar numbers, so anyone who has the salt can hash every one of them on a single GPU and reverse every stored value. The "salt" therefore has to be a secret key held in KMS, which makes it a blind index under another name.

To rotate without the plaintext, each index version is computed from the previous one. Version 1 is the HMAC of the value. Version 2 is the HMAC of version 1's digest, under the new key. A rotation can move every stored index forward without ever seeing an Aadhaar number. While a rotation is running, a lookup computes one candidate per version still in use and queries `index = ANY($1)`, so searches keep working halfway through.

## The trap: "already encrypted, skip it"

This one comes from a review of a different service, a payments backend we built for a client. Its encryption function had a sensible-looking shortcut. If the input already starts with the ciphertext prefix, it is already encrypted, so return it unchanged. That made backfills and repeated saves idempotent.

Now picture a user typing a value that starts with that prefix into a form. It is unlikely, but a support agent pasting from a log could do it. The value gets stored as-is, because the write path decided it was ciphertext. Every later read tries to decrypt it, fails, and reports a broken key. A single row now looks like a key management incident.

The fix that service shipped is to treat a value as ciphertext only if it is well formed, and for the looser legacy format only if it actually decrypts. Everything else is ordinary input and gets encrypted. In our own system the column transformer never passes anything through. It always encrypts what the app gives it, and key rotation uses its own function that decrypts first. I would build it that way again. The write path should not guess whether input is plaintext.

## Where I would start

If you hold identifiers you need to find but never need to sort or search partially, this is how I would set it up:

- Encrypt in the app with AES-GCM, with a key per tenant or per customer, wrapped by KMS.
- Bind the owner's id into the additional authenticated data, so ciphertext can't move between owners.
- Add a blind index column only for fields you look up by exact value, with a key per purpose and a fixed normalisation.
- Version both formats from day one, because you will rotate a key eventually.
- Never let the write path skip encryption because the input looks encrypted.
