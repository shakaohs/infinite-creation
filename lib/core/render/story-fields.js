// 导演工作台可直接写的 Stage 3 内容列（单一事实来源）
//
// 单独成文件是为了避开循环依赖：`shot-composite.js`（复合创建/插入）与
// `story-shot-edit.js`（工作台编辑）都要这份白名单，而前者的 `applyShotAssets`
// 又被后者复用 —— 两份模块互相 import 会在 ESM 初始化期踩 TDZ。
//
// 只放**创作内容**：画面、构图、光、景别、机位、运镜、时长、台词、旁白、音效、切点、目的。
// 不放：`segment_id`（投影派生）、`voice_ids`（资产派生）、`shot_no`/`global_no`（排序原语）、
// `qc_status`/`spec_source`/`fill_confidence`（求解与质检的产物）。
export const SHOT_EDIT_FIELDS = Object.freeze([
  'visual_content', 'composition', 'lighting', 'shot_size',
  'cam_direction', 'cam_height', 'cam_roll_deg', 'cam_pos', 'cam_target', 'cam_distance_m',
  'lens_mm', 'fov_deg', 'movement', 'movement_amp', 'cam_path', 'composition_rule', 'cam_note',
  'dialogue', 'speakers', 'narration', 'sfx', 'music_cue',
  'story_duration', 'time_slices', 'speed_ramp', 'is_cut_point', 'time_jump',
  'purpose', 'dramatic_value', 'info_delta', 'dialogue_function', 'is_insert',
  'scene_key', 'scene_id', 'scene_uid', 'beat_key',
]);
