'use client';

import React, { useEffect, useState, useMemo, useDeferredValue, useSyncExternalStore } from 'react';
import { CourseItem, TreeNode, ThemeType } from '@/types/course';
import Icon from './Icon';
import MoreMenu from './MoreMenu';
import { useAudio } from '@/context/AudioContext';
import { isFavorite, type FavoriteRecord } from '@/lib/playbackStore';
import { courseMatchesQuery } from '@/lib/courseSearch';
import {
  getRecentCoursesSnapshot,
  getRecentCoursesServerSnapshot,
  subscribeRecentCourses
} from '@/lib/recentCourses';
import type { DirKey, DirMediaFilter } from '@/lib/catalogDirectory';

/**
 * How many recently-visited courses are remembered and displayed.
 *
 * Shared by the reader and the writer below so the stored list and the rendered
 * list can never drift apart.
 */
interface TreeNavProps {
  courses: CourseItem[];
  selectedCourse: CourseItem | null;
  onSelectCourse: (course: CourseItem) => void;
  /** Palette class applied to the sidebar shell. */
  theme: ThemeType;
  onOpenSettings: () => void;
  onGoHome?: () => void;
  favorites: FavoriteRecord[];
  onToggleFavorite: (course: CourseItem) => void;
  /** Opens the page listing every course in a branch (the count pill). */
  /**
   * Opens the page listing every course in a branch (the count pill). The
   * sidebar's media filter goes along, so the page starts with the same
   * courses the pill counted.
   */
  onOpenDirectory?: (dir: DirKey, filter: DirMediaFilter) => void;
}

type MediaFilterType = DirMediaFilter;

export default function TreeNav({
  courses,
  selectedCourse,
  onSelectCourse,
  theme,
  onOpenSettings,
  onGoHome,
  favorites,
  onToggleFavorite,
  onOpenDirectory
}: TreeNavProps) {
  const { currentTrack } = useAudio();
  const [searchQuery, setSearchQuery] = useState('');
  const deferredSearchQuery = useDeferredValue(searchQuery);

  const [mediaFilter, setMediaFilter] = useState<MediaFilterType>('all');
  const [expandedNodes, setExpandedNodes] = useState<Record<string, boolean>>({});

  // Recently Visited Courses History.
  //
  // Read from an external store rather than mirrored into state by an effect:
  // the list is written when a course is opened, so the write belongs in the
  // click handler, and the read is a snapshot subscription.
  const [isRecentOpen, setIsRecentOpen] = useState<boolean>(true);
  const [isFavoritesOpen, setIsFavoritesOpen] = useState<boolean>(true);
  const recentCourseIds = useSyncExternalStore(
    subscribeRecentCourses,
    getRecentCoursesSnapshot,
    getRecentCoursesServerSnapshot
  );

  /**
   * Selection handler for every entry point in the sidebar.
   *
   * The visit is recorded by the page's `openCourse`, so a course opened from
   * the home page lands in 最近研讀 too (it used to be recorded only here).
   */
  const handleOpenCourse = (course: CourseItem) => {
    onSelectCourse(course);
  };

  /**
   * Reveals the open course in the tree.
   *
   * Opening a course from the home page, 繼續研讀 or a deep link left the tree
   * fully collapsed, so the sidebar gave no hint where the course lives. The
   * ancestors are expanded during render (the same adjust-on-change idiom the
   * other components use) and the row is scrolled into view after commit.
   */
  const [revealedCourseId, setRevealedCourseId] = useState<number | null>(null);
  if (selectedCourse && revealedCourseId !== selectedCourse.id) {
    setRevealedCourseId(selectedCourse.id);
    const c = selectedCourse;
    setExpandedNodes((prev) => ({
      ...prev,
      [`main-${c.main_menu}`]: true,
      [`sub-${c.main_menu}-${c.sub_menu}`]: true,
      [`topic-${c.sub_menu}-${c.topic}`]: true
    }));
  }

  const selectedCourseId = selectedCourse?.id ?? null;
  useEffect(() => {
    if (selectedCourseId === null) return;
    const row = document.querySelector<HTMLElement>(`[data-course-id="${selectedCourseId}"]`);
    row?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [selectedCourseId]);

  const recentList = useMemo(() => {
    // Index the catalog once so the "recently studied" lookup stays O(n) overall
    // instead of running a linear scan per recent id.
    const byId = new Map<number, CourseItem>();
    for (const c of courses) byId.set(c.id, c);
    return recentCourseIds
      .map((id) => byId.get(id))
      .filter((c): c is CourseItem => Boolean(c));
  }, [recentCourseIds, courses]);

  /**
   * Favorites resolved against the live catalog.
   *
   * A stored favorite whose course disappeared from the catalog (renamed or
   * removed upstream) is skipped rather than rendered as a dead chip; its
   * record is left in storage so it comes back if the course returns.
   */
  const favoriteList = useMemo(() => {
    const byId = new Map<number, CourseItem>();
    for (const c of courses) byId.set(c.id, c);
    return favorites
      .map((fav) => byId.get(fav.id))
      .filter((c): c is CourseItem => Boolean(c));
  }, [favorites, courses]);

  // Build hierarchical tree: Main Menu -> Sub Menu -> Topic -> Courses with O(N) Map Indexing
  const treeData = useMemo(() => {
    const rootNodes: TreeNode[] = [];
    const mainMap = new Map<string, TreeNode>();
    const subMap = new Map<string, TreeNode>();
    const topicMap = new Map<string, TreeNode>();

    const q = deferredSearchQuery.trim().toLowerCase();

    courses.forEach((course) => {
      // 1. Filter by media type pill if selected
      // The 音訊 pill must test whether an audio file actually exists, not the
      // episode count. `total_episodes === 0` matched nothing in the catalog
      // (every row has episodes), so 音訊 showed the same 684 rows as 全部 while
      // 161 courses have no audio_path at all — 157 of them video-only.
      if (mediaFilter === 'audio' && !course.audio_path) return;
      if (mediaFilter === 'video' && !course.video_path) return;
      if (mediaFilter === 'pdf' && (!course.pdfs || course.pdfs.length === 0)) return;

      // 2. Filter by search query
      // Search the branch titles the user can actually see in the tree as well
      // as the row's own fields; matching only name/location/time/topic meant
      // typing a visible category such as 開示與法語 returned "未找到".
      //
      // Every term must match (AND, not OR): typing "金剛 1998" used to return
      // every 金剛 course plus every 1998 course, which is rarely what a reader
      // narrowing a catalogue wants. PDF filenames are included because the
      // lecture-note titles are often the only place a topic is named in full.
      if (q && !courseMatchesQuery(course, q)) return;

      let mainNode = mainMap.get(course.main_menu);
      if (!mainNode) {
        mainNode = {
          id: `main-${course.main_menu}`,
          label: course.main_menu_title,
          type: 'menu',
          children: [],
          count: 0,
          dir: { main: course.main_menu }
        };
        mainMap.set(course.main_menu, mainNode);
        rootNodes.push(mainNode);
      }
      mainNode.count = (mainNode.count || 0) + 1;

      // 2. Sub Menu - O(1) Hash Map lookup
      const subKey = `${course.main_menu}__${course.sub_menu}`;
      let subNode = subMap.get(subKey);
      if (!subNode) {
        subNode = {
          id: `sub-${course.main_menu}-${course.sub_menu}`,
          label: course.sub_menu_title,
          type: 'submenu',
          children: [],
          count: 0,
          dir: { main: course.main_menu, sub: course.sub_menu }
        };
        subMap.set(subKey, subNode);
        mainNode.children?.push(subNode);
      }
      subNode.count = (subNode.count || 0) + 1;

      // 3. Topic - O(1) Hash Map lookup
      const topicLabel = course.topic_title && course.topic_title.trim() !== '' ? course.topic_title : '通用主題';
      const topicKey = `${subKey}__${course.topic}`;
      let topicNode = topicMap.get(topicKey);
      if (!topicNode) {
        topicNode = {
          id: `topic-${course.sub_menu}-${course.topic}`,
          label: topicLabel,
          type: 'topic',
          children: [],
          count: 0,
          dir: { main: course.main_menu, sub: course.sub_menu, topic: course.topic || '' }
        };
        topicMap.set(topicKey, topicNode);
        subNode.children?.push(topicNode);
      }
      topicNode.count = (topicNode.count || 0) + 1;

      // 4. Course Leaf Node
      topicNode.children?.push({
        id: `course-${course.id}`,
        label: course.name,
        type: 'course',
        course: course
      });
    });

    return rootNodes;
  }, [courses, deferredSearchQuery, mediaFilter]);

  const filteredCount = useMemo(() => {
    return treeData.reduce((acc, node) => acc + (node.count || 0), 0);
  }, [treeData]);

  const toggleNode = (id: string) => {
    setExpandedNodes((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const expandAll = () => {
    const newExpanded: Record<string, boolean> = {};
    const traverse = (nodes: TreeNode[]) => {
      nodes.forEach((n) => {
        if (n.children && n.children.length > 0) {
          newExpanded[n.id] = true;
          traverse(n.children);
        }
      });
    };
    traverse(treeData);
    setExpandedNodes(newExpanded);
  };

  const collapseAll = () => {
    setExpandedNodes({});
  };

  const searching = deferredSearchQuery.trim().length > 0;

  const renderTreeNodes = (nodes: TreeNode[], depth = 0) => {
    return nodes.map((node) => {
      const isExpanded = expandedNodes[node.id] || deferredSearchQuery.trim().length > 0;
      const isSelected = selectedCourse?.id === node.course?.id;

      if (node.type === 'course') {
        const hasVideo = !!node.course?.video_path;
        const isCurrentlyPlayingCourse = currentTrack && currentTrack.courseId === node.course?.id;

        const favored = node.course ? isFavorite(favorites, node.course.id) : false;

        return (
          <li key={node.id} className="tree-leaf-item">
            <div className="tree-leaf-row">
              <button
                onClick={() => node.course && handleOpenCourse(node.course)}
                className={`tree-leaf-btn ${isSelected ? 'selected' : ''} ${searching ? 'with-meta' : ''}`}
                style={{ paddingLeft: `${depth * 14 + 16}px` }}
                data-course-id={node.course?.id}
                aria-current={isSelected ? 'page' : undefined}
              >
                <span className="leaf-icon" aria-hidden="true">
                  {isCurrentlyPlayingCourse ? (
                    <span className="tree-playing-icon" title="背景播放中"><Icon name="volume" size={1} /></span>
                  ) : hasVideo ? (
                    <Icon name="video" size={1} />
                  ) : (
                    <Icon name="audio" size={1} />
                  )}
                </span>
                {searching && node.course ? (
                  // Search results: courses of the same name (four 《金剛般若波羅蜜經》)
                  // only differ by year and place, so those come on a second
                  // line, and the title is no longer squeezed by the badges.
                  <span className="leaf-text">
                    <span className={`leaf-title ${isCurrentlyPlayingCourse ? 'playing-highlight' : ''}`}>
                      {node.label}
                    </span>
                    <span className="leaf-meta">
                      {[
                        node.course.time,
                        node.course.location,
                        node.course.sub_menu_title,
                        node.course.total_episodes ? `${node.course.total_episodes} 集` : '',
                        hasVideo ? '影音' : '',
                        node.course.pdfs && node.course.pdfs.length > 0 ? '講義' : ''
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                  </span>
                ) : (
                  <>
                    <span className={`leaf-title ${isCurrentlyPlayingCourse ? 'playing-highlight' : ''}`}>
                      {node.label}
                    </span>
                    {hasVideo && <span className="badge-video" title="包含影音影片">影音</span>}
                    {node.course?.total_episodes ? (
                      <span className="badge-episodes">{node.course.total_episodes}集</span>
                    ) : null}
                    {node.course?.pdfs && node.course.pdfs.length > 0 && (
                      <span className="badge-pdf" title={`包含 ${node.course.pdfs.length} 份 PDF 講義筆記`}>講義</span>
                    )}
                  </>
                )}
              </button>
              {node.course && (
                <button
                  type="button"
                  className={`leaf-favorite-btn ${favored ? 'active' : ''}`}
                  title={favored ? '移除收藏' : '加入收藏（可在側欄「我的收藏」快速回到本課程）'}
                  aria-label={favored ? `從收藏移除《${node.label}》` : `收藏《${node.label}》`}
                  aria-pressed={favored}
                  onClick={() => {
                    if (node.course) onToggleFavorite(node.course);
                  }}
                >
                  <Icon name={favored ? 'star-filled' : 'star'} size={1} />
                </button>
              )}
            </div>
          </li>
        );
      }

      const hasChildren = node.children && node.children.length > 0;

      /*
       * Apple HIG sidebars.md: "show no more than two levels of hierarchy in a
       * sidebar … consider a split view that includes a content list between
       * the sidebar items and detail view". A topic row therefore opens its
       * directory page (the content list) instead of unfolding a fourth level
       * of course rows. While searching, matching courses are still listed
       * under their topics so a result is one tap away.
       */
      if (node.type === 'topic' && node.dir && onOpenDirectory && !deferredSearchQuery.trim()) {
        const containsSelected = !!selectedCourse && node.id === `topic-${selectedCourse.sub_menu}-${selectedCourse.topic}`;
        return (
          <li key={node.id} className="tree-branch-item">
            <div className={`tree-branch-row ${node.type}`}>
              <button
                type="button"
                className={`tree-branch-header topic tree-topic-link ${containsSelected ? 'selected' : ''}`}
                style={{ paddingLeft: `${depth * 14 + 12}px` }}
                onClick={() => node.dir && onOpenDirectory(node.dir, mediaFilter)}
                aria-current={containsSelected ? 'true' : undefined}
                title={`查看「${node.label}」全部 ${node.count} 門課程`}
              >
                <span className="branch-label">{node.label}</span>
                <span className="branch-count" aria-label={`${node.count} 門課程`}>{node.count}</span>
              </button>
            </div>
          </li>
        );
      }

      return (
        <li key={node.id} className="tree-branch-item">
          {/* The header toggles the branch; the count pill beside it opens the
              branch's own page. Two sibling buttons, since a button cannot
              hold another. */}
          <div className={`tree-branch-row ${node.type}`}>
            <button
              type="button"
              className={`tree-branch-header ${node.type}`}
              style={{ paddingLeft: `${depth * 14 + 12}px` }}
              onClick={() => hasChildren && toggleNode(node.id)}
              aria-expanded={hasChildren ? isExpanded : undefined}
            >
              <span className={`arrow-icon ${isExpanded ? 'open' : ''}`} aria-hidden="true">
                {hasChildren ? <Icon name="chevron-right" size={0.95} /> : '•'}
              </span>
              <span className="branch-label">{node.label}</span>
              {node.count !== undefined && !(onOpenDirectory && node.dir) && (
                <span className="branch-count" aria-label={`${node.count} 門課程`}>({node.count})</span>
              )}
            </button>
            {node.count !== undefined && onOpenDirectory && node.dir && (
              <button
                type="button"
                className="branch-count-pill"
                title={`查看「${node.label}」全部 ${node.count} 門課程`}
                aria-label={`查看「${node.label}」全部 ${node.count} 門課程`}
                onClick={() => node.dir && onOpenDirectory(node.dir, mediaFilter)}
              >
                {/* The folder marks the pill as the way into the 目錄總覽 page. */}
                <span className="branch-count-icon" aria-hidden="true"><Icon name="folder" size={0.95} /></span>
                {node.count}
              </button>
            )}
          </div>
          {hasChildren && isExpanded && (
            <ul className="tree-sub-list">{renderTreeNodes(node.children!, depth + 1)}</ul>
          )}
        </li>
      );
    });
  };

  const handleBrandClick = () => {
    setSearchQuery('');
    setMediaFilter('all');
    if (onGoHome) {
      onGoHome();
    }
  };

  return (
    <aside className={`sidebar ${theme} ${searching ? 'is-searching' : ''}`}>
      <div className="sidebar-header">
        <div
          className="brand"
          onClick={handleBrandClick}
          role="button"
          tabIndex={0}
          title="點擊回到玅境法軒首頁"
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              handleBrandClick();
            }
          }}
        >
          <div className="logo-icon logo-seal" aria-hidden="true">玅</div>
          <div>
            <h1 className="brand-title">玅境法軒</h1>
            <p className="brand-subtitle">玅境長老經典講記講述</p>
          </div>
        </div>

        {/* Top-Left Settings Modal Trigger Button */}
        <button
          onClick={onOpenSettings}
          className="settings-open-btn"
          title="開啟系統與字體設定面板"
        >
          <Icon name="settings" size={1} /> 設定
        </button>
      </div>

      <div className="search-section">
        <div className="search-input-wrapper">
          <span className="search-icon"><Icon name="search" size={1} /></span>
          <input
            type="text"
            placeholder="搜尋經論名稱、地點、年份..."
            aria-label="搜尋課程"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="search-input"
            enterKeyHint="search"
            autoComplete="off"
          />
          {searchQuery && (
            <button className="search-clear" onClick={() => setSearchQuery('')} aria-label="清除搜尋">
              <Icon name="close" size={1} />
            </button>
          )}
        </div>

        {/* Media Filter Pills, with 展開 / 摺疊 behind 「⋯」 beside them (v3.1.0). */}
        <div className="filter-row">
        <div className="media-filter-pills">
          <button
            className={`filter-pill ${mediaFilter === 'all' ? 'active' : ''}`}
            onClick={() => setMediaFilter('all')}
            aria-pressed={mediaFilter === 'all'}
          >
            全部
          </button>
          <button
            className={`filter-pill ${mediaFilter === 'audio' ? 'active' : ''}`}
            onClick={() => setMediaFilter('audio')}
            aria-pressed={mediaFilter === 'audio'}
          >
            音訊
          </button>
          <button
            className={`filter-pill ${mediaFilter === 'video' ? 'active' : ''}`}
            onClick={() => setMediaFilter('video')}
            aria-pressed={mediaFilter === 'video'}
          >
            影音
          </button>
          <button
            className={`filter-pill ${mediaFilter === 'pdf' ? 'active' : ''}`}
            onClick={() => setMediaFilter('pdf')}
            aria-pressed={mediaFilter === 'pdf'}
          >
            講義
          </button>
        </div>
          <MoreMenu
            className="tree-more"
            label="目錄選項"
            items={[
              { label: '全部展開', icon: 'chevron-down', onSelect: expandAll },
              { label: '全部摺疊', icon: 'chevron-up', onSelect: collapseAll }
            ]}
          />
        </div>

        {/* The count only while a filter or search narrows the tree; the
            branches carry their own counts. */}
        {(mediaFilter !== 'all' || deferredSearchQuery.trim()) && (
          <div className="tree-actions">
            <span className="total-badge">
              {filteredCount} / {courses.length} 門課程
            </span>
          </div>
        )}
      </div>

      {/* Phones, drawer opened from 搜尋 with nothing typed yet. */}
      {!searching && (
        <p className="drawer-search-hint">輸入經論名稱、講述地點或年份，例如「金剛」「法雲寺」「1995」。</p>
      )}

      {/* Recently Visited Courses Shortcut */}
      {recentList.length > 0 && !deferredSearchQuery.trim() && (
        <div className="recent-study-section">
          <button
            type="button"
            className="recent-study-header"
            aria-expanded={isRecentOpen}
            onClick={() => setIsRecentOpen(!isRecentOpen)}
            title="點擊展開/收合最近研讀課程"
          >
            <span className="recent-study-title">⭐ 最近研讀 ({recentList.length})</span>
            <span className={`recent-arrow ${isRecentOpen ? 'open' : ''}`}>
              <Icon name={isRecentOpen ? 'chevron-down' : 'chevron-right'} size={0.95} />
            </span>
          </button>
          {isRecentOpen && (
            <div className="recent-study-chips">
              {recentList.map((c) => (
                <button
                  key={c.id}
                  onClick={() => handleOpenCourse(c)}
                  className={`recent-chip ${selectedCourse?.id === c.id ? 'active' : ''}`}
                  title={`重返研讀：${c.name}`}
                >
                  <span className="recent-chip-icon"><Icon name="book" size={1} /></span>
                  <span className="recent-chip-name">{c.name}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {/* My Favorites */}
      {favoriteList.length > 0 && !deferredSearchQuery.trim() && (
        <div className="recent-study-section favorites-section">
          <button
            type="button"
            className="recent-study-header"
            aria-expanded={isFavoritesOpen}
            onClick={() => setIsFavoritesOpen(!isFavoritesOpen)}
            title="點擊展開/收合我的收藏"
          >
            <span className="recent-study-title">我的收藏 ({favoriteList.length})</span>
            <span className={`recent-arrow ${isFavoritesOpen ? 'open' : ''}`}>
              <Icon name={isFavoritesOpen ? 'chevron-down' : 'chevron-right'} size={0.95} />
            </span>
          </button>
          {isFavoritesOpen && (
            <div className="recent-study-chips">
              {favoriteList.map((c) => (
                <span key={c.id} className="recent-chip-wrapper">
                  <button
                    onClick={() => handleOpenCourse(c)}
                    className={`recent-chip ${selectedCourse?.id === c.id ? 'active' : ''}`}
                    title={`前往《${c.name}》`}
                  >
                    <span className="recent-chip-icon"><Icon name="star-filled" size={1} /></span>
                    <span className="recent-chip-name">{c.name}</span>
                  </button>
                  <button
                    className="favorite-remove-btn"
                    onClick={() => onToggleFavorite(c)}
                    title="移除收藏"
                    aria-label={`從收藏移除《${c.name}》`}
                  >
                    <Icon name="close" size={1} />
                  </button>
                </span>
              ))}
            </div>
          )}
        </div>
      )}

      <nav className="tree-container">
        {treeData.length > 0 ? (
          // v3.0.7: search results as one flat list (the branch goes in each
          // row's second line); three levels of indent took a quarter of a
          // phone's width and wrapped every year/place line.
          <ul className={`tree-root-list ${searching ? 'search-results-flat' : ''}`}>
            {searching ? renderTreeNodes(flattenLeaves(treeData)) : renderTreeNodes(treeData)}
          </ul>
        ) : (
          <div className="no-search-results">
            {courses.length === 0
              ? '正在載入目錄…'
              : searchQuery.trim()
              ? `未找到符合「${searchQuery.trim()}」的課程`
              : '這個分類目前沒有課程'}
          </div>
        )}
      </nav>

      <footer className="sidebar-footer">
        <button
          type="button"
          onClick={onOpenSettings}
          className="sidebar-copyright-link"
          title="點擊檢視法雲資訊網 (fayun.org) 著作權與非營利弘法聲明"
        >
          © 版權所有：法雲資訊網 fayun.org
        </button>
      </footer>
    </aside>
  );
}

/** Every course row under `nodes`, in tree order, without the branches. */
function flattenLeaves(nodes: TreeNode[]): TreeNode[] {
  const out: TreeNode[] = [];
  const walk = (list: TreeNode[]) => {
    for (const n of list) {
      if (n.type === 'course') out.push(n);
      else if (n.children) walk(n.children);
    }
  };
  walk(nodes);
  return out;
}
