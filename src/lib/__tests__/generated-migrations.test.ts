import { D1_MIGRATIONS } from '@/lib/d1-migrations.generated';

test('generated migrations cover all top-level sql files in order', () => {
  expect(D1_MIGRATIONS.map((m) => m.filename)).toEqual([
    '001_initial_schema.sql',
    '002_add_music_play_records.sql',
    '003_add_new_episodes_to_play_records.sql',
    '004_add_tvbox_subscribe_token.sql',
    '005_music_v2.sql',
    '006_manga.sql',
    '007_books.sql',
    '008_web_push_notifications.sql',
    '009_telegram_bot.sql',
    '010_add_is_anime_to_play_records.sql',
    '011_local_settings_sync.sql',
    '012_music_v2_history_sort_order.sql',
    '013_add_is_duanju_to_play_records.sql',
    '014_ensure_legacy_columns.sql',
    '015_add_line_to_play_records.sql',
    '016_add_is_invalid_to_favorites.sql',
  ]);
});
