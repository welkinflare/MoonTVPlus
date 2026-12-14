/* eslint-disable no-console */

import { NextResponse } from 'next/server';

import { db } from '@/lib/db';
import { getSetupStatus } from '@/lib/setup';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic'; // 禁用缓存

const NO_STORE = { 'Cache-Control': 'no-store' };

/**
 * 首次初始化状态：`{ needsSetup, username }`。
 *
 * 只读接口，不需要 BUILD_TARGET 守卫；写入（POST /api/setup）才受限。
 * 路由内不调用 ensureD1Schema：Worker 入口已保证建表，避免路由与部署细节耦合。
 */
export async function GET() {
  try {
    const status = await getSetupStatus(db);
    return NextResponse.json(status, { headers: NO_STORE });
  } catch (error) {
    console.error('读取初始化状态失败', error);
    return NextResponse.json(
      { error: '读取初始化状态失败' },
      { status: 500, headers: NO_STORE }
    );
  }
}
