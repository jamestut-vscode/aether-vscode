/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

declare module 'vscode' {

	/**
	 * Where dragged items land, relative to the tree item they were dropped on:
	 * - `before`, `after`: next to the target, in the same parent.
	 * - `inside`: in the target if it is a container, or in the root if there is no target. If the target is a leaf:
	 *   in the parent of that leaf, as its last container.
	 * - `insideStart`: in the target, which is an expanded container, as its first child.
	 */
	export type TreeDropPosition = 'before' | 'after' | 'inside' | 'insideStart';

	export interface TreeDragAndDropController<T> {

		/**
		 * Opts in to insertion lines and drop positions for items that are dragged within this tree. Other drags are not affected.
		 *
		 * Both lists contain {@link TreeItem.contextValue context values}, which have to match exactly. Within each parent,
		 * the tree must list all containers above all leaves. Items with any other context value cannot be moved and are not
		 * drop targets. If they are dragged together with containers or leaves, `handleDrop` has to ignore them.
		 *
		 * When such items are dropped, the tree view selects the containers and leaves among them and focuses one of them, without
		 * scrolling. {@link TreeView.selection} and {@link TreeView.activeItem} are up to date when `handleDrop` is called.
		 *
		 * The value is read once, when the tree view is created.
		 */
		readonly dropPositions?: {
			readonly containers: readonly string[];
			readonly leaves: readonly string[];
		};

		/**
		 * Called when a drag and drop action results in a drop on the tree that this `DragAndDropController` belongs to.
		 *
		 * @param target The tree element that was dropped on, for every position. When undefined, the drop was on the empty area.
		 * @param dataTransfer The data transfer items of the source of the drag.
		 * @param token A cancellation token indicating that the drop has been cancelled.
		 * @param position Where the items land. Only given for a drag within this tree when {@link TreeDragAndDropController.dropPositions `dropPositions`} is set.
		 */
		handleDrop?(target: T | undefined, dataTransfer: DataTransfer, token: CancellationToken, position?: TreeDropPosition): Thenable<void> | void;
	}
}
