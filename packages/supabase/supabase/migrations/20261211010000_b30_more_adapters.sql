alter table public.sources
  drop constraint sources_kind_check;

alter table public.sources
  add constraint sources_kind_check check (
    kind in (
      'kindle_cloud',
      'kindle_usb',
      'readwise_import',
      'web_clip',
      'apple_books',
      'kobo',
      'newsletter',
      'manual',
      'rss',
      'telegram',
      'google_play_books',
      'pocket',
      'instapaper'
    )
  );

alter table public.capture_uploads
  drop constraint capture_uploads_provider_check;

alter table public.capture_uploads
  add constraint capture_uploads_provider_check check (
    provider in (
      'readwise',
      'kindle_clippings',
      'kindle_cloud',
      'apple_books',
      'kobo',
      'newsletter',
      'opml',
      'google_play_books',
      'pocket',
      'instapaper'
    )
  );

alter table public.capture_events
  drop constraint capture_events_provider_check;

alter table public.capture_events
  add constraint capture_events_provider_check check (
    provider in (
      'web_clip',
      'ios_share',
      'email',
      'readwise',
      'kindle_clippings',
      'kindle_cloud',
      'apple_books',
      'kobo',
      'newsletter',
      'highlight',
      'standalone_highlight',
      'note',
      'api',
      'rss',
      'opml',
      'telegram',
      'google_play_books',
      'pocket',
      'instapaper'
    )
  );
