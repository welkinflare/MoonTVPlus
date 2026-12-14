/* eslint-disable no-console */

import { NextRequest, NextResponse } from 'next/server';

import { db } from '@/lib/db';
import {
  createOwner,
  getSetupStatus,
  SetupAlreadyCompletedError,
  SetupValidationError,
} from '@/lib/setup';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic'; // 禁用缓存

const NO_STORE = { 'Cache-Control': 'no-store' };

/**
 * 首次初始化只在 Cloudflare 部署（或显式 ALLOW_SETUP=1）下开放。
 * 其他后端保留旧的 `PASSWORD` 模式，不给远程创建 owner 留入口。
 */
function isSetupEnabled(): boolean {
  return (
    process.env.BUILD_TARGET === 'cloudflare' ||
    process.env.ALLOW_SETUP === '1'
  );
}

/** 创建首个 owner；用户名固定取自 `USERNAME`，请求体只需要密码。 */
export async function POST(req: NextRequest) {
  if (!isSetupEnabled()) {
    return NextResponse.json(
      { error: '初始化接口未开放' },
      { status: 403, headers: NO_STORE }
    );
  }

  try {
    const body = (await req.json().catch(() => null)) as {
      password?: unknown;
    } | null;

    const password = body?.password;
    if (typeof password !== 'string' || password.length === 0) {
      return NextResponse.json(
        { error: '密码不能为空' },
        { status: 400, headers: NO_STORE }
      );
    }

    const status = await getSetupStatus(db);
    if (!status.needsSetup) {
      return NextResponse.json(
        { error: '系统已完成初始化，请直接登录' },
        { status: 409, headers: NO_STORE }
      );
    }

    await createOwner({ username: status.username, password }, db);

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
