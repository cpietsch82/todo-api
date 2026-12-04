import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import request from "supertest";
import type { Server } from "node:http";
import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import type { Todo, User } from "@/db/schema";
import { todoListMembers, todoLists, type TodoList } from "@/modules/todo-lists/schema/todo-list.schema";
import { TodoAPI } from "@/modules/todos/TodoAPI";
import { TodoCommentAPI } from "@/modules/todos/TodoCommentAPI";
import { todoCommentMentions, todoComments } from "@/modules/todos/schema/todo.comment.schema";
import { resolveModule } from "@/modules/core/resolveModule";
import { createAuthHeader, generateTodo, generateTodoComment, generateUser } from "@tests/test.helpers";
import { getTestServer } from "@tests/integration.setup";

describe("unseen mentions", () => {
  let server: Server;
  let owner: User;
  let editor: User;
  let viewer: User;
  let list: TodoList;
  let todo: Todo;

  beforeAll(() => {
    resolveModule(TodoAPI);
    resolveModule(TodoCommentAPI);
    server = getTestServer();
  });

  beforeEach(async () => {
    owner = await generateUser({ username: "olaf" });
    editor = await generateUser({ username: "edda" });
    viewer = await generateUser({ username: "vera" });
    [list] = await db.insert(todoLists).values({ name: "Einkauf", ownerId: owner.userId }).returning();
    await db.insert(todoListMembers).values([
      { listId: list.listId, userId: editor.userId, role: "editor" },
      { listId: list.listId, userId: viewer.userId, role: "viewer" },
    ]);
    todo = await generateTodo(editor.userId, { listId: list.listId, title: "Milch kaufen" });
  });

  const getMentions = async (user: User) =>
    request(server).get("/api/todo-comments/mentions").set(await createAuthHeader(user));

  const markSeen = async (user: User, todoId: string) =>
    request(server).post("/api/todo-comments/mentions/seen").set(await createAuthHeader(user)).send({ todoId });

  /** a comment of author on the todo that mentions the given users, with unseen mention rows */
  const commentMentioning = async (
    author: User,
    mentioned: User[],
    extra: Partial<typeof todoComments.$inferInsert> = {},
    onTodo: Todo = todo,
  ) => {
    const comment = await generateTodoComment(onTodo.todoId, author.userId, {
      comment: `Schau mal ${mentioned.map((u) => `<@${u.userId}>`).join(" ")}`,
      ...extra,
    });
    await db.insert(todoCommentMentions).values(mentioned.map((u) => ({ commentId: comment.commentId, userId: u.userId })));
    return comment;
  };

  it("should list a mention by another member with todo, list, author and excerpt", async () => {
    const comment = await commentMentioning(editor, [viewer]);

    const response = await getMentions(viewer);

    expect(response.status).toBe(200);
    expect(response.body.total).toBe(1);
    expect(response.body.items).toHaveLength(1);
    expect(response.body.items[0]).toEqual({
      commentId: comment.commentId,
      todoId: todo.todoId,
      todoTitle: "Milch kaufen",
      listId: list.listId,
      listName: "Einkauf",
      author: { userId: editor.userId, username: "edda" },
      excerpt: "Schau mal @vera",
      createdAt: comment.createdAt.toISOString(),
    });
    expect(response.body.items[0].excerpt).toContain("@vera");
  });

  it("should list a mention of the list owner", async () => {
    await commentMentioning(editor, [owner]);

    const response = await getMentions(owner);

    expect(response.status).toBe(200);
    expect(response.body.total).toBe(1);
  });

  it("should list the newest first and at most 20, with the total of all", async () => {
    const created = [];
    for (let i = 0; i < 21; i++) {
      created.push(
        await commentMentioning(editor, [viewer], { createdAt: new Date(Date.UTC(2026, 10, 1, 10, i)) }),
      );
    }

    const response = await getMentions(viewer);

    expect(response.status).toBe(200);
    expect(response.body.items).toHaveLength(20);
    expect(response.body.total).toBe(21);
    expect(response.body.items.map((item: { commentId: string }) => item.commentId)).toEqual(
      created
        .slice(1)
        .reverse()
        .map((comment) => comment.commentId),
    );
  });

  it("should leave out a deleted comment (placeholder)", async () => {
    // the mention row is kept on purpose: the query itself has to leave the placeholder out
    await commentMentioning(editor, [viewer], { deletedAt: new Date(), comment: null });

    const response = await getMentions(viewer);

    expect(response.status).toBe(200);
    expect(response.body.items).toEqual([]);
    expect(response.body.total).toBe(0);
  });

  it("should leave out mentions in a list the user was removed from", async () => {
    await commentMentioning(editor, [viewer]);
    await db
      .delete(todoListMembers)
      .where(and(eq(todoListMembers.listId, list.listId), eq(todoListMembers.userId, viewer.userId)));

    const response = await getMentions(viewer);

    expect(response.status).toBe(200);
    expect(response.body.items).toEqual([]);
    expect(response.body.total).toBe(0);
  });

  it("should leave out mentions of other users", async () => {
    await commentMentioning(editor, [owner]);

    const response = await getMentions(viewer);

    expect(response.body.items).toEqual([]);
    expect(response.body.total).toBe(0);
  });

  it("should leave out a mention of oneself", async () => {
    await commentMentioning(viewer, [viewer]);

    const response = await getMentions(viewer);

    expect(response.body.items).toEqual([]);
    expect(response.body.total).toBe(0);
  });

  it("should mark the mentions in one todo as seen and keep those in another todo", async () => {
    const otherTodo = await generateTodo(editor.userId, { listId: list.listId, title: "Brot kaufen" });
    await commentMentioning(editor, [viewer]);
    await commentMentioning(owner, [viewer]);
    const other = await commentMentioning(editor, [viewer], {}, otherTodo);

    const first = await markSeen(viewer, todo.todoId);
    expect(first.status).toBe(204);
    expect(first.body).toEqual({});

    const response = await getMentions(viewer);
    expect(response.body.total).toBe(1);
    expect(response.body.items.map((item: { commentId: string }) => item.commentId)).toEqual([other.commentId]);

    expect((await markSeen(viewer, todo.todoId)).status).toBe(204);
    expect((await markSeen(viewer, otherTodo.todoId)).status).toBe(204);
    expect((await getMentions(viewer)).body.total).toBe(0);
  });

  it("should not mark the mentions of other users in the same todo", async () => {
    await commentMentioning(editor, [viewer, owner]);

    await markSeen(viewer, todo.todoId);

    expect((await getMentions(owner)).body.total).toBe(1);
  });

  it("should show a mention written after marking as unseen again", async () => {
    await commentMentioning(editor, [viewer]);
    await markSeen(viewer, todo.todoId);

    const created = await request(server)
      .post("/api/todo-comments")
      .set(await createAuthHeader(editor))
      .send({ commentRecord: { todoId: todo.todoId, comment: `Nochmal <@${viewer.userId}>` } });
    expect(created.status).toBe(201);

    const response = await getMentions(viewer);
    expect(response.body.total).toBe(1);
    expect(response.body.items[0]).toMatchObject({ commentId: created.body.commentId, excerpt: "Nochmal @vera" });
  });

  it("should refuse marking a todo the user may not see with 403", async () => {
    const stranger = await generateUser();
    const foreignTodo = await generateTodo(stranger.userId);

    expect((await markSeen(viewer, foreignTodo.todoId)).status).toBe(403);
  });

  it("should refuse an invalid todoId with 400", async () => {
    expect((await markSeen(viewer, "not-a-uuid")).status).toBe(400);
  });

  it("should refuse requests without token with 401", async () => {
    expect((await request(server).get("/api/todo-comments/mentions")).status).toBe(401);
    expect(
      (await request(server).post("/api/todo-comments/mentions/seen").send({ todoId: todo.todoId })).status,
    ).toBe(401);
  });
});
