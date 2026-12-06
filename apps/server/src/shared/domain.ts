/**
 * 运行时桥接：Node 的类型擦除不允许 node_modules 下的 .ts，
 * 而 npm workspace 会把 @poker/* 链接进 node_modules。
 * 因此服务端统一从这里按相对路径引入共享包（仅此一处路径耦合）。
 * 未来接入构建流水线后可删除本文件，改回包名引用。
 */
export * from '../../../../packages/domain/src/index.ts';
