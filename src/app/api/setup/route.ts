/* eslint-disable no-console */

import { NextRequest, NextResponse } from 'next/server';

import { db } from '@/lib/db';
import {
  createOwner,
  decideSetupPost,
  getSetupStatus,
  isSetupEnabled,
  SetupAlreadyCompletedError,
  SetupValidationError,
} from '@/lib/setup';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic'; // 禁用缓存

const NO_STORE = { 'Cache-Control': 'no-store' };

/**
 * 创建首个 owner；用户名固定取自 `USERNAME`，请求体只需要密码。
 *
 * 决策（403 / 400 / 409）由 `decideSetupPost` 完成，这里只负责 IO：
 * 只有前两道判断都通过时才读取存储状态，避免无谓的 DB 访问。
 */
export async function POST(req: NextRequest) {
  try {
    const enabled = isSetupEnabled({
      buildTarget: process.env.BUILD_TARGET,
      allowSetup: process.env.ALLOW_SETUP,
    });

    const body = (await req.json().catch(() => null)) as {
      password?: unknown;
    } | null;
    const password = body?.password;

    const early = decideSetupPost({ enabled, password });
    if (early.action === 'reject') {
      return NextResponse.json(
        { error: early.error },
        { status: early.status, headers: NO_STORE }
      );
    }

    const status = await getSetupStatus(db);
    const decision = decideSetupPost({
      enabled,
      password,
      needsSetup: status.needsSetup,
    });
    if (decision.action === 'reject') {
      return NextResponse.json(
        { error: decision.error },
        { status: decision.status, headers: NO_STORE }
      );
    }

    await createOwner(
      { username: status.username, password: password as string },
      db
    );

    return NextResponse.json(
      { ok: true, username: status.username },
      { headers: NO_STORE }
    );
  } catch (error) {
    if (error instanceof SetupAlreadyCompletedError) {
      return NextResponse.json(
        { error: error.message },
        { status: 409, headers: NO_STORE }
      );
    }
    if (error instanceof SetupValidationError) {
      return NextResponse.json(
        { error: error.message },
        { status: 400, headers: NO_STORE }
      );
    }

    console.error('初始化管理员失败', error);
    return NextResponse.json(
      { error: '服务器错误' },
      { status: 500, headers: NO_STORE }
    );
  }
}
